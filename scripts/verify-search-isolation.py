#!/usr/bin/env python3
"""
Proves meeting search shows each user only meetings they may read — on the web API
(GET /api/search) and through the MCP search_meetings tool — and that the index
follows a meeting: an edited note or title is found by its new words, and a
deleted meeting's text is gone from the index, not merely hidden.

Throwaway users and teams; synthetic meetings whose notes and transcripts carry
marker words, written to S3 (never under uploads/, so no pipeline runs) and
indexed through SearchIndexFn. Nothing real is read. Everything is removed at the
end, pass or fail.

    .venv/bin/python scripts/verify-search-isolation.py
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import boto3
from pycognito import Cognito

STACK = os.environ.get("STACK", "MeetingSttStack")
REGION = os.environ.get("AWS_REGION", "us-east-1")
CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

cfn = boto3.client("cloudformation", region_name=REGION)
outputs = {o["OutputKey"]: o["OutputValue"] for o in cfn.describe_stacks(StackName=STACK)["Stacks"][0]["Outputs"]}
SITE = outputs["SiteUrl"].rstrip("/")
POOL, CLIENT, TABLE, BUCKET = outputs["UserPoolId"], outputs["UserPoolClientId"], outputs["TableName"], outputs["DataBucket"]
MCP_URL = f"{SITE}/mcp"
resources = [r for p in cfn.get_paginator("list_stack_resources").paginate(StackName=STACK) for r in p["StackResourceSummaries"]]
INDEX_FN = next(r["PhysicalResourceId"] for r in resources
                if r["LogicalResourceId"].startswith("SearchIndexFn") and r["ResourceType"] == "AWS::Lambda::Function")

cognito = boto3.client("cognito-idp", region_name=REGION)
ddb = boto3.resource("dynamodb", region_name=REGION).Table(TABLE)
s3 = boto3.client("s3", region_name=REGION)
lam = boto3.client("lambda", region_name=REGION)

STAMP = str(int(time.time()))
T1, T2, T3 = (f"searchprobe{STAMP}{s}" for s in "abc")
EMAIL = {k: f"search-probe-{k}-{STAMP}@example.invalid" for k in "ab"}
PASSWORD = {k: f"Probe!{secrets.token_hex(6)}Aa1" for k in "ab"}
# Latin markers: the index keeps a Latin word whole, so a marker matches exactly itself.
COMMON = f"zqcommon{STAMP}"
mark = lambda label: f"zq{label}{STAMP}"

results: list[tuple[bool, str]] = []
created: dict[str, list] = {"users": [], "groups": [], "meetings": [], "subs": []}


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((ok, name))
    print(f"{'PASS' if ok else 'FAIL'}  {name}{f' ({detail})' if detail and not ok else ''}")


def ulid() -> str:
    n = (int(time.time() * 1000) << 80) | secrets.randbits(80)
    return "".join(CROCKFORD[(n >> (5 * i)) & 31] for i in range(25, -1, -1))


def http(method, url, headers, body=None):
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return r.status, dict(r.headers), r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode()


def api(token, method, path, payload=None):
    body = json.dumps(payload).encode() if payload is not None else b""
    headers = {"X-Id-Token": token, "x-amz-content-sha256": hashlib.sha256(body).hexdigest()}
    if payload is not None:
        headers["Content-Type"] = "application/json"
    status, _, text = http(method, f"{SITE}/api{path}", headers, body if payload is not None else None)
    try:
        return status, (json.loads(text) if text else {}), text
    except json.JSONDecodeError:
        return status, {"raw": text[:200]}, text


def search(token, q, **extra):
    status, body, raw = api(token, "GET", "/search?" + urllib.parse.urlencode({"q": q, **extra}))
    return status, {r["meetingId"] for r in body.get("results", [])}, raw


def top(token, q, **extra):
    """The first result's meeting id, and every id returned."""
    _, body, _ = api(token, "GET", "/search?" + urllib.parse.urlencode({"q": q, **extra}))
    ids = [r["meetingId"] for r in body.get("results", [])]
    return (ids[0] if ids else None), set(ids)

# Marker words are random Latin strings, and meaning search finds them close to one
# another: a search for one marker may also return the searcher's other test
# meetings, marked as similar in meaning. The checks therefore ask what matters —
# the right meeting first, and never a meeting the searcher may not read.


_rpc = 0


def tool(key, name, **args):
    global _rpc
    out = {}
    for method, params in (("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                           "clientInfo": {"name": "search-probe", "version": "1"}}),
                           ("tools/call", {"name": name, "arguments": args})):
        _rpc += 1
        headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
                   "MCP-Protocol-Version": "2025-06-18", "Authorization": f"Bearer {key}"}
        _, rh, text = http("POST", MCP_URL, headers, json.dumps({"jsonrpc": "2.0", "id": _rpc, "method": method, "params": params}).encode())
        if "text/event-stream" in {k.lower(): v for k, v in rh.items()}.get("content-type", ""):
            text = "\n".join(line[5:].strip() for line in text.splitlines() if line.startswith("data:"))
        out = json.loads(text) if text else {}
    result = out.get("result") or {}
    return bool(result.get("isError")) or "error" in out, "\n".join(c.get("text", "") for c in result.get("content", []))


def token_for(k):
    u = Cognito(POOL, CLIENT, username=EMAIL[k], user_pool_region=REGION)
    u.authenticate(password=PASSWORD[k])
    return u.id_token


def new_key(token, k):
    status, body, _ = api(token, "POST", "/mcp-keys", {"name": "search-probe", "expiresInDays": 30, "password": PASSWORD[k]})
    assert status == 201, f"key creation failed: {status} {body}"
    return body["key"]


def invoke_index(event):
    r = lam.invoke(FunctionName=INDEX_FN, Payload=json.dumps(event).encode())
    text = r["Payload"].read().decode()
    assert "FunctionError" not in r, f"SearchIndexFn failed: {text[:300]}"
    return json.loads(text)


def make_user(k):
    cognito.admin_create_user(UserPoolId=POOL, Username=EMAIL[k], MessageAction="SUPPRESS",
                              UserAttributes=[{"Name": "email", "Value": EMAIL[k]}, {"Name": "email_verified", "Value": "true"}])
    cognito.admin_set_user_password(UserPoolId=POOL, Username=EMAIL[k], Password=PASSWORD[k], Permanent=True)
    created["users"].append(EMAIL[k])
    sub = next(a["Value"] for a in cognito.admin_get_user(UserPoolId=POOL, Username=EMAIL[k])["UserAttributes"] if a["Name"] == "sub")
    created["subs"].append(sub)
    return sub


def join(k, group):
    if group not in created["groups"]:
        cognito.create_group(UserPoolId=POOL, GroupName=group)
        created["groups"].append(group)
    cognito.admin_add_user_to_group(UserPoolId=POOL, Username=EMAIL[k], GroupName=group)


def meeting_item(mid, team, owner, owner_email, label, start):
    return {
        "pk": f"MEETING#{mid}", "sk": "META", "meetingId": mid, "teamId": team, "teams": [team],
        "owner": owner, "ownerEmail": owner_email, "title": f"검색 격리 검사 {label}", "startUtc": start,
        "status": "DONE", "noteKey": f"notes/{mid}/note.md", "dialogueKey": f"transcripts/{mid}/dialogue.json",
        "durationSec": 60, "gsi1pk": f"TEAM#{team}", "gsi1sk": f"START#{start}", "createdAt": start, "updatedAt": start,
    }


def make_meeting(team, owner, owner_email, label):
    mid = ulid()
    start = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - 3600))
    created["meetings"].append(mid)
    s3.put_object(Bucket=BUCKET, Key=f"notes/{mid}/note.md", ContentType="text/markdown; charset=utf-8",
                  Body=f"## 요약\n{COMMON} 회의 노트 {mark(label)}\n".encode())
    s3.put_object(Bucket=BUCKET, Key=f"transcripts/{mid}/dialogue.json", ContentType="application/json",
                  Body=json.dumps({"turns": [{"speaker": "spk_0", "startSec": 42, "text": f"전사문에서만 나오는 말 {mark(label + 'talk')}"}],
                                   "speakers": ["spk_0"]}).encode())
    ddb.put_item(Item=meeting_item(mid, team, owner, owner_email, label, start))
    invoke_index({"op": "index", "meetingId": mid})
    return mid


def wait_for(fn, timeout=90):
    """The index refreshes about every 10 s: poll instead of sleeping a fixed time."""
    deadline = time.time() + timeout
    while True:
        ok = fn()
        if ok or time.time() > deadline:
            return ok
        time.sleep(4)


def cleanup():
    for mid in created["meetings"]:
        try:
            invoke_index({"op": "drop", "meetingId": mid, "counts": {"title": 1, "note": 3, "transcript": 3}})
        except Exception as e:
            print(f"could not drop passages of {mid}: {e}")
        for item in ddb.query(KeyConditionExpression="pk = :p", ExpressionAttributeValues={":p": f"MEETING#{mid}"})["Items"]:
            ddb.delete_item(Key={"pk": item["pk"], "sk": item["sk"]})
        for key in (f"notes/{mid}/note.md", f"transcripts/{mid}/dialogue.json"):
            s3.delete_object(Bucket=BUCKET, Key=key)
    for sub in created["subs"]:
        for item in ddb.query(IndexName="gsi1", KeyConditionExpression="gsi1pk = :p",
                              ExpressionAttributeValues={":p": f"MCPKEYS#{sub}"})["Items"]:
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


def main():
    sub_a, sub_b = make_user("a"), make_user("b")
    join("a", f"team-{T1}")
    join("a", f"team-{T2}")
    join("b", f"team-{T2}")
    join("b", f"team-personal-{sub_a}")  # forged: B names a group after A's private scope

    m = {
        "t1": make_meeting(T1, sub_a, EMAIL["a"], "t1"),
        "t2": make_meeting(T2, sub_b, EMAIL["b"], "t2"),
        "priv": make_meeting(f"personal-{sub_a}", sub_a, EMAIL["a"], "priv"),
        "t3": make_meeting(T3, "nobody", "nobody@example.invalid", "t3"),
    }
    ta, tb = token_for("a"), token_for("b")
    mine = {m["t1"], m["t2"], m["priv"]}
    ready = wait_for(lambda: search(ta, COMMON)[1] >= mine)
    check("index ready: A finds A's meetings by a word in their notes", ready)

    # -- A
    status, got, raw = search(ta, COMMON)
    check("A: exactly A's team, B's team and A's private meeting", status == 200 and got == mine, f"{status} {got}")
    check("A: nothing of a team A is not in, not even its id or words", m["t3"] not in raw and mark("t3") not in raw)
    first, got = top(ta, mark("priv") + "talk")
    check("A: a word said only in a transcript finds its meeting first", first == m["priv"] and got <= mine, f"{first} {got}")
    _, got, _ = search(ta, COMMON, team=T1)
    check("A, team scope: that team only", got == {m["t1"]}, str(got))
    _, got, _ = search(ta, COMMON, team="personal")
    check("A, 나만 보기: the private meeting only", got == {m["priv"]}, str(got))

    # -- B
    status, got, raw = search(tb, COMMON)
    check("B: B's team only", status == 200 and got == {m["t2"]}, f"{status} {got}")
    check("B: no id or words of A's team or private meetings",
          all(s not in raw for s in (m["t1"], m["priv"], mark("t1"), mark("priv"))))
    _, got, _ = search(tb, mark("priv"))
    check("B: A's private meeting cannot be found by its own words", m["priv"] not in got and got <= {m["t2"]}, str(got))
    status, _, _ = search(tb, COMMON, team=T1)
    check("B: naming a team B is not in is refused", status == 403, str(status))
    status, _, raw = search(tb, COMMON, team=f"personal-{sub_a}")
    check("B: a forged personal group grants nothing", status == 403 and mark("priv") not in raw, str(status))
    status, _, _ = api(tb, "GET", "/search?q=")
    check("an empty query is refused", status == 400, str(status))

    # -- sharing and membership apply on the next search
    status, _, _ = api(ta, "PATCH", f"/meetings/{m['t1']}", {"teams": [T1, T2]})
    _, got, _ = search(tb, COMMON)
    check("shared into B's team: B finds it at once", status == 200 and m["t1"] in got, f"{status} {got}")
    api(ta, "PATCH", f"/meetings/{m['t1']}", {"teams": [T1]})
    _, got, _ = search(tb, COMMON)
    check("unshared: gone on the next search", m["t1"] not in got, str(got))

    # -- MCP
    ka, kb = new_key(ta, "a"), new_key(tb, "b")
    err, out = tool(ka, "search_meetings", query=COMMON)
    check("MCP A: the same three meetings", not err and all(x in out for x in mine) and m["t3"] not in out, out[:200])
    err, out = tool(kb, "search_meetings", query=COMMON)
    check("MCP B: B's team only", not err and m["t2"] in out and all(x not in out for x in (m["t1"], m["priv"], m["t3"])), out[:200])
    err, out = tool(kb, "search_meetings", query=COMMON, team=T1)
    check("MCP B: cannot name A's team", err, out[:200])

    cognito.admin_remove_user_from_group(UserPoolId=POOL, Username=EMAIL["a"], GroupName=f"team-{T2}")
    _, got, _ = search(ta, COMMON)
    check("A removed from B's team: B's team meeting gone on the next search", m["t2"] not in got and m["t1"] in got, str(got))
    err, out = tool(ka, "search_meetings", query=COMMON)
    check("…through MCP too", m["t2"] not in out and m["t1"] in out, out[:200])

    # -- the index follows the meeting
    new_word = mark("edited")
    status, _, _ = api(ta, "PUT", f"/meetings/{m['t1']}/note", {"note": f"## 요약\n고친 노트 {new_word}"})
    found = wait_for(lambda: top(ta, new_word)[0] == m["t1"])
    check("note edited: found by its new words", status == 200 and found, str(status))
    gone = wait_for(lambda: top(ta, mark("t1"))[0] != m["t1"])
    check("note edited: no longer found first by the words it lost", gone)
    title_word = mark("retitled")
    status, _, _ = api(ta, "PATCH", f"/meetings/{m['t1']}", {"title": f"새 제목 {title_word}"})
    check("title changed: found first by the new title", status == 200 and wait_for(lambda: top(ta, title_word)[0] == m["t1"]), str(status))

    # Delete, then put the record back: if its text were still indexed, it would be found again.
    priv_item = ddb.get_item(Key={"pk": f"MEETING#{m['priv']}", "sk": "META"})["Item"]
    status, _, _ = api(ta, "DELETE", f"/meetings/{m['priv']}")
    time.sleep(20)  # the drop runs asynchronously; give it and a refresh time
    ddb.put_item(Item={k: v for k, v in priv_item.items() if k not in ("searchIndexedAt", "searchCounts")})
    _, got, _ = search(ta, mark("priv"))
    _, got2, _ = search(ta, mark("priv") + "talk")
    check("deleted meeting: its note and transcript are gone from the index",
          status == 200 and m["priv"] not in got and m["priv"] not in got2, f"{status} {got} {got2}")
    return 0


if __name__ == "__main__":
    try:
        main()
    finally:
        cleanup()
    failed = [n for ok, n in results if not ok]
    print(f"\nRESULT: {len(results) - len(failed)}/{len(results)} passed")
    sys.exit(1 if failed else 0)
