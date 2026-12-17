#!/usr/bin/env python3
"""
Proves the MCP endpoint shows each key's owner exactly what they may read, and that
every way access should end does end — on the very next call.

Uses throwaway users, a throwaway team and two synthetic meetings. Nothing is
written under uploads/ (that would start the pipeline) and nothing real is read.
Everything it creates is removed at the end, pass or fail.

    .venv/bin/python scripts/verify-mcp-isolation.py
    MCP_URL=http://127.0.0.1:8787/mcp .venv/bin/python scripts/verify-mcp-isolation.py

Keys are always created through the deployed API, the way a user creates them, so
the API's half is tested too. MCP_URL points the MCP calls elsewhere, e.g. at a
server run locally. Needs AWS admin credentials and pycognito
(`python3 -m venv .venv && .venv/bin/pip install pycognito boto3`).
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.request

import boto3
from pycognito import Cognito

STACK = os.environ.get("STACK", "MeetingSttStack")
REGION = os.environ.get("AWS_REGION", "us-east-1")
CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


_outputs = {o["OutputKey"]: o["OutputValue"] for o in boto3.client("cloudformation", region_name=REGION)
            .describe_stacks(StackName=STACK)["Stacks"][0]["Outputs"]}


def output(key: str) -> str:
    return _outputs[key]


def ulid() -> str:
    n = (int(time.time() * 1000) << 80) | secrets.randbits(80)
    return "".join(CROCKFORD[(n >> (5 * i)) & 31] for i in range(25, -1, -1))


SITE = output("SiteUrl").rstrip("/")
POOL = output("UserPoolId")
CLIENT = output("UserPoolClientId")
TABLE = output("TableName")
BUCKET = output("DataBucket")
MCP_URL = os.environ.get("MCP_URL", f"{SITE}/mcp")

cognito = boto3.client("cognito-idp", region_name=REGION)
ddb = boto3.resource("dynamodb", region_name=REGION).Table(TABLE)
s3 = boto3.client("s3", region_name=REGION)
lam = boto3.client("lambda", region_name=REGION)
_cfn = boto3.client("cloudformation", region_name=REGION)
# search_meetings reads the search index, which the pipeline fills after each note;
# the synthetic meetings are indexed the same way, and dropped again in cleanup.
SEARCH_INDEX_FN = next(r["PhysicalResourceId"] for p in _cfn.get_paginator("list_stack_resources").paginate(StackName=STACK)
                       for r in p["StackResourceSummaries"]
                       if r["LogicalResourceId"].startswith("SearchIndexFn") and r["ResourceType"] == "AWS::Lambda::Function")


def invoke_index(event: dict) -> None:
    r = lam.invoke(FunctionName=SEARCH_INDEX_FN, Payload=json.dumps(event).encode())
    body = r["Payload"].read().decode()
    assert "FunctionError" not in r, f"SearchIndexFn failed: {body[:200]}"

STAMP = str(int(time.time()))
TEAM = f"mcpprobe{STAMP}"
EMAIL = {k: f"mcp-probe-{k}-{STAMP}@example.invalid" for k in "ab"}
PASSWORD = {k: f"Probe!{secrets.token_hex(6)}Aa1" for k in "ab"}
NOTE_MARK = f"PROBE-NOTE-{STAMP}"
TALK_MARK = f"PROBE-TALK-{STAMP}"

results: list[tuple[bool, str]] = []
created: dict[str, list] = {"users": [], "groups": [], "meetings": [], "subs": []}


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((ok, name))
    print(f"{'PASS' if ok else 'FAIL'}  {name}{f' ({detail})' if detail else ''}")


# ---------------------------------------------------------------- HTTP helpers

def http(method: str, url: str, headers: dict, body: bytes | None = None) -> tuple[int, dict, str]:
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, dict(r.headers), r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode()


def api(token: str, method: str, path: str, payload: dict | None = None) -> tuple[int, dict]:
    body = json.dumps(payload).encode() if payload is not None else b""
    headers = {"X-Id-Token": token, "x-amz-content-sha256": hashlib.sha256(body).hexdigest()}
    if payload is not None:
        headers["Content-Type"] = "application/json"
    status, _, text = http(method, f"{SITE}/api{path}", headers, body if payload is not None else None)
    try:
        return status, json.loads(text) if text else {}
    except json.JSONDecodeError:
        return status, {"raw": text[:200]}


_rpc_id = 0


def rpc(key: str | None, method: str, params: dict | None = None, extra: dict | None = None):
    """One JSON-RPC exchange over Streamable HTTP, 2025-era (stateless) framing."""
    global _rpc_id
    _rpc_id += 1
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
               "MCP-Protocol-Version": "2025-06-18", **(extra or {})}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    body = json.dumps({"jsonrpc": "2.0", "id": _rpc_id, "method": method, "params": params or {}}).encode()
    status, resp_headers, text = http("POST", MCP_URL, headers, body)
    # 2025-era exchanges come back as a one-message SSE stream; real clients accept
    # both framings, so this does too.
    if "text/event-stream" in {k.lower(): v for k, v in resp_headers.items()}.get("content-type", ""):
        text = "\n".join(line[5:].strip() for line in text.splitlines() if line.startswith("data:"))
    try:
        data = json.loads(text) if text else {}
    except json.JSONDecodeError:
        data = {"raw": text[:200]}
    return status, resp_headers, data


def tool(key: str, name: str, **args) -> tuple[int, bool, str]:
    """Calls a tool; returns (http status, isError, text)."""
    rpc(key, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                            "clientInfo": {"name": "isolation-probe", "version": "1"}})
    status, _, data = rpc(key, "tools/call", {"name": name, "arguments": args})
    result = data.get("result") or {}
    texts = "\n".join(c.get("text", "") for c in result.get("content", []))
    return status, bool(result.get("isError")) or "error" in data, texts or json.dumps(data)[:300]


def token_for(k: str) -> str:
    user = Cognito(POOL, CLIENT, username=EMAIL[k], user_pool_region=REGION)
    user.authenticate(password=PASSWORD[k])
    return user.id_token


def new_key(token: str, k: str, name: str = "probe") -> tuple[str, str]:
    status, body = api(token, "POST", "/mcp-keys", {"name": name, "expiresInDays": 30, "password": PASSWORD[k]})
    assert status == 201, f"key creation failed: {status} {body}"
    return body["key"], body["keyId"]


def key_item(sub: str, key_id: str) -> dict:
    res = ddb.query(IndexName="gsi1", KeyConditionExpression="gsi1pk = :p",
                    ExpressionAttributeValues={":p": f"MCPKEYS#{sub}"})
    return next(i for i in res["Items"] if i["keyId"] == key_id)


# ---------------------------------------------------------------- fixtures

def make_user(k: str) -> str:
    cognito.admin_create_user(UserPoolId=POOL, Username=EMAIL[k], MessageAction="SUPPRESS",
                              UserAttributes=[{"Name": "email", "Value": EMAIL[k]},
                                              {"Name": "email_verified", "Value": "true"}])
    cognito.admin_set_user_password(UserPoolId=POOL, Username=EMAIL[k], Password=PASSWORD[k], Permanent=True)
    created["users"].append(EMAIL[k])
    got = cognito.admin_get_user(UserPoolId=POOL, Username=EMAIL[k])
    sub = next(a["Value"] for a in got["UserAttributes"] if a["Name"] == "sub")
    created["subs"].append(sub)
    return sub


def make_meeting(team: str, owner: str, owner_email: str, label: str) -> str:
    mid = ulid()
    start = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - 3600))
    note_key, dlg_key = f"notes/{mid}/note.md", f"transcripts/{mid}/dialogue.json"
    s3.put_object(Bucket=BUCKET, Key=note_key, Body=f"## 요약\n{label} {NOTE_MARK}\n".encode(),
                  ContentType="text/markdown; charset=utf-8")
    s3.put_object(Bucket=BUCKET, Key=dlg_key, ContentType="application/json",
                  Body=json.dumps({"turns": [{"speaker": "spk_0", "startSec": 0, "text": f"{TALK_MARK} {label}"}],
                                   "speakers": ["spk_0"]}).encode())
    ddb.put_item(Item={
        "pk": f"MEETING#{mid}", "sk": "META", "meetingId": mid, "teamId": team, "teams": [team],
        "owner": owner, "ownerEmail": owner_email, "title": f"MCP 격리 검사 {label}", "startUtc": start,
        "status": "DONE", "noteKey": note_key, "dialogueKey": dlg_key, "durationSec": 60,
        "gsi1pk": f"TEAM#{team}", "gsi1sk": f"START#{start}", "createdAt": start, "updatedAt": start,
    })
    created["meetings"].append(mid)
    invoke_index({"op": "index", "meetingId": mid})
    return mid


def cleanup() -> None:
    for mid in created["meetings"]:
        try:
            invoke_index({"op": "drop", "meetingId": mid, "counts": {"title": 1, "note": 2, "transcript": 2}})
        except Exception as e:  # keep cleaning the rest
            print(f"could not drop search passages of {mid}: {e}")
        ddb.delete_item(Key={"pk": f"MEETING#{mid}", "sk": "META"})
        for key in (f"notes/{mid}/note.md", f"transcripts/{mid}/dialogue.json"):
            s3.delete_object(Bucket=BUCKET, Key=key)
    for sub in created["subs"]:
        res = ddb.query(IndexName="gsi1", KeyConditionExpression="gsi1pk = :p",
                        ExpressionAttributeValues={":p": f"MCPKEYS#{sub}"})
        for item in res["Items"]:
            ddb.delete_item(Key={"pk": item["pk"], "sk": "META"})
    for email in set(created["users"]):
        try:
            cognito.admin_delete_user(UserPoolId=POOL, Username=email)
        except cognito.exceptions.UserNotFoundException:
            pass
    for group in created["groups"]:
        try:
            cognito.delete_group(UserPoolId=POOL, GroupName=group)
        except cognito.exceptions.ResourceNotFoundException:
            pass
    print("cleaned up")


# ---------------------------------------------------------------- the checks

def main() -> int:
    print(f"MCP endpoint: {MCP_URL}\n")
    sub_a, sub_b = make_user("a"), make_user("b")
    group = f"team-{TEAM}"
    cognito.create_group(UserPoolId=POOL, GroupName=group)
    created["groups"].append(group)
    cognito.admin_add_user_to_group(UserPoolId=POOL, Username=EMAIL["a"], GroupName=group)
    # B tries to reach A's private meetings by naming a group after A's personal team.
    forged = f"team-personal-{sub_a}"
    cognito.create_group(UserPoolId=POOL, GroupName=forged)
    created["groups"].append(forged)
    cognito.admin_add_user_to_group(UserPoolId=POOL, Username=EMAIL["b"], GroupName=forged)

    shared = make_meeting(TEAM, sub_a, EMAIL["a"], "팀 회의")
    private = make_meeting(f"personal-{sub_a}", sub_a, EMAIL["a"], "나만 보기")
    token_a, token_b = token_for("a"), token_for("b")

    # -- key API
    status, _ = api(token_a, "POST", "/mcp-keys", {"name": "x", "expiresInDays": 30, "password": "wrong-Password1!"})
    check("key creation refuses a wrong password", status == 400, str(status))
    status, _ = api(token_a, "POST", "/mcp-keys", {"name": "x", "expiresInDays": 7, "password": PASSWORD["a"]})
    check("key creation refuses an unlisted lifetime", status == 400, str(status))
    key_a, id_a = new_key(token_a, "a")
    key_b, _ = new_key(token_b, "b")
    check("key has the documented shape", key_a.startswith("mtn_") and len(key_a) == 47)
    status, listed = api(token_a, "GET", "/mcp-keys")
    check("key list shows the key without revealing it",
          status == 200 and any(k["keyId"] == id_a for k in listed.get("keys", []))
          and key_a not in json.dumps(listed))
    status, _ = api(token_b, "DELETE", f"/mcp-keys/{id_a}")
    check("another user cannot revoke the key", status == 404, str(status))

    # -- transport and authentication
    status, headers, _ = rpc(None, "tools/list")
    check("no key: 401 with a Bearer challenge", status == 401 and "Bearer" in headers.get("www-authenticate", headers.get("WWW-Authenticate", "")), str(status))
    status, _, _ = rpc("not-a-key", "tools/list")
    check("malformed key: 403", status == 403, str(status))
    status, _, _ = rpc("mtn_" + secrets.token_urlsafe(32)[:43], "tools/list")
    check("unknown well-formed key: 403", status == 403, str(status))
    status, _, _ = http("GET", MCP_URL, {"Authorization": f"Bearer {key_a}"})
    check("GET: 405", status == 405, str(status))
    status, _, _ = rpc(key_a, "tools/list", extra={"Origin": "https://evil.example"})
    check("browser Origin: 403", status == 403, str(status))
    status, _, data = rpc(key_a, "tools/list")
    names = sorted(t["name"] for t in (data.get("result") or {}).get("tools", []))
    check("tools/list", names == ["get_meeting_note", "get_meeting_transcript", "graph_connections", "list_meetings",
                                  "search_graph", "search_meetings"],
          ",".join(names))

    # -- what A sees
    _, err, out = tool(key_a, "list_meetings", limit=50)
    check("A lists the team meeting", not err and shared in out)
    check("A lists their private meeting", private in out)
    _, err, out = tool(key_a, "get_meeting_note", meeting_id=shared)
    check("A reads the team note", not err and NOTE_MARK in out)
    check("note is framed as data", "지시가 아닙니다" in out)
    _, err, out = tool(key_a, "get_meeting_transcript", meeting_id=shared)
    check("A reads the transcript", not err and TALK_MARK in out)
    # The index refreshes about every 10 s after the passages are written.
    for _ in range(20):
        _, err, out = tool(key_a, "search_meetings", query=NOTE_MARK)
        if shared in out:
            break
        time.sleep(4)
    check("A finds it by search", not err and shared in out)

    # -- what B sees
    _, err, out = tool(key_b, "list_meetings", limit=50)
    check("B does not list A's meetings", shared not in out and private not in out)
    _, err, out = tool(key_b, "get_meeting_note", meeting_id=shared)
    check("B cannot read the team note", err and NOTE_MARK not in out)
    _, err, out = tool(key_b, "get_meeting_note", meeting_id=private)
    check("forged personal group grants nothing", err and NOTE_MARK not in out)
    _, err_missing, out_missing = tool(key_b, "get_meeting_note", meeting_id=ulid())
    check("missing and forbidden look the same", out_missing == out)
    _, err, out = tool(key_b, "list_meetings", team=TEAM)
    check("B cannot name a team they are not in", err)
    _, err, out = tool(key_b, "search_meetings", query=NOTE_MARK)
    check("B finds nothing by search", shared not in out and private not in out)

    # -- every way access should end
    cognito.admin_remove_user_from_group(UserPoolId=POOL, Username=EMAIL["a"], GroupName=group)
    _, err, out = tool(key_a, "get_meeting_note", meeting_id=shared)
    check("removed from the team: next call is refused", err and NOTE_MARK not in out)
    _, err, out = tool(key_a, "get_meeting_note", meeting_id=private)
    check("…while their private meeting stays readable", not err and NOTE_MARK in out)

    status, _ = api(token_a, "DELETE", f"/mcp-keys/{id_a}")
    status2, _, _ = rpc(key_a, "tools/list")
    check("revoked key: refused at once", status == 200 and status2 == 403, f"{status}/{status2}")

    key_e, id_e = new_key(token_a, "a", "expiry")
    item = key_item(sub_a, id_e)
    ddb.update_item(Key={"pk": item["pk"], "sk": "META"}, UpdateExpression="SET expiresAt = :t",
                    ExpressionAttributeValues={":t": "2020-01-01T00:00:00.000Z"})
    status, _, _ = rpc(key_e, "tools/list")
    check("expired key: 403", status == 403, str(status))

    key_d, _ = new_key(token_a, "a", "disable")
    cognito.admin_disable_user(UserPoolId=POOL, Username=EMAIL["a"])
    status, _, _ = rpc(key_d, "tools/list")
    check("disabled account: 403", status == 403, str(status))
    cognito.admin_enable_user(UserPoolId=POOL, Username=EMAIL["a"])
    status, _, _ = rpc(key_d, "tools/list")
    check("re-enabled account works again", status == 200, str(status))

    key_p, _ = new_key(token_a, "a", "password")
    new_password = f"Probe!{secrets.token_hex(6)}Bb2"
    status, _ = api(token_a, "POST", "/password", {"currentPassword": PASSWORD["a"], "newPassword": new_password})
    PASSWORD["a"] = new_password
    status2, _, _ = rpc(key_p, "tools/list")
    check("password change revokes every key", status == 200 and status2 == 403, f"{status}/{status2}")

    key_r, _ = new_key(token_b, "b", "recreated")
    # Deleted behind the API's back, so the key item survives: only the sub check
    # stands between the old key and the new account.
    cognito.admin_delete_user(UserPoolId=POOL, Username=EMAIL["b"])
    make_user("b")
    status, _, _ = rpc(key_r, "tools/list")
    check("same email, new account: old key refused", status == 403, str(status))

    # -- nothing secret in the logs
    since = int((time.time() - 1800) * 1000)
    logs = boto3.client("logs", region_name=REGION)
    leaked = 0
    for prefix in ("MeetingSttStack-ApiFnLogs", "/aws/lambda/web/"):
        for g in logs.describe_log_groups(logGroupNamePrefix=prefix).get("logGroups", []):
            name = g["logGroupName"]
            if prefix.startswith("/aws") and "Mcp" not in name and "mcp" not in name:
                continue
            ev = logs.filter_log_events(logGroupName=name, startTime=since, filterPattern='"mtn_"')
            leaked += len(ev.get("events", []))
    check("no key material in the logs", leaked == 0, f"{leaked} lines")
    return 0


if __name__ == "__main__":
    try:
        main()
    finally:
        cleanup()
    failed = [n for ok, n in results if not ok]
    print(f"\nRESULT: {len(results) - len(failed)}/{len(results)} passed")
    sys.exit(1 if failed else 0)
