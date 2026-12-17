#!/usr/bin/env python3
"""
Proves the knowledge graph shows each user only the facts of meetings they may read:
on the web API (GET /api/graph) and through the MCP graph tools.

Uses throwaway users and teams, and synthetic meetings whose graphs are written
straight into Neptune through GraphFn, so nothing calls the model and nothing real
is read. Every graph also carries one entity that all of them share, which is the
case that matters: the node is the same IRI everywhere, and only the readable
meetings' evidence may come back with it. Everything created is removed at the
end, pass or fail.

    .venv/bin/python scripts/verify-graph-isolation.py

Needs AWS admin credentials and pycognito
(`python3 -m venv .venv && .venv/bin/pip install pycognito boto3`).
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import socket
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
POOL, CLIENT, TABLE = outputs["UserPoolId"], outputs["UserPoolClientId"], outputs["TableName"]
MCP_URL = f"{SITE}/mcp"


def stack_resource(logical_prefix: str, kind: str) -> str:
    pages = cfn.get_paginator("list_stack_resources").paginate(StackName=STACK)
    found = [r["PhysicalResourceId"] for p in pages for r in p["StackResourceSummaries"]
             if r["LogicalResourceId"].startswith(logical_prefix) and r["ResourceType"] == kind]
    assert len(found) == 1, f"expected one {kind} named {logical_prefix}*, found {found}"
    return found[0]


GRAPH_FN = stack_resource("GraphFn", "AWS::Lambda::Function")
CLUSTER = stack_resource("GraphCluster", "AWS::Neptune::DBCluster")

cognito = boto3.client("cognito-idp", region_name=REGION)
ddb = boto3.resource("dynamodb", region_name=REGION).Table(TABLE)
lam = boto3.client("lambda", region_name=REGION)

STAMP = str(int(time.time()))
T1, T2, T3 = (f"graphprobe{STAMP}{s}" for s in "abc")
EMAIL = {k: f"graph-probe-{k}-{STAMP}@example.invalid" for k in "ab"}
PASSWORD = {k: f"Probe!{secrets.token_hex(6)}Aa1" for k in "ab"}
COMMON = f"probe-common-{STAMP}"  # the workload every graph mentions

results: list[tuple[bool, str]] = []
created: dict[str, list] = {"users": [], "groups": [], "meetings": [], "subs": []}


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((ok, name))
    print(f"{'PASS' if ok else 'FAIL'}  {name}{f' ({detail})' if detail and not ok else ''}")


def ulid() -> str:
    n = (int(time.time() * 1000) << 80) | secrets.randbits(80)
    return "".join(CROCKFORD[(n >> (5 * i)) & 31] for i in range(25, -1, -1))


# ---------------------------------------------------------------- HTTP

def http(method: str, url: str, headers: dict, body: bytes | None = None) -> tuple[int, dict, str]:
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return r.status, dict(r.headers), r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode()


def api(token: str, method: str, path: str, payload: dict | None = None) -> tuple[int, dict, str]:
    body = json.dumps(payload).encode() if payload is not None else b""
    headers = {"X-Id-Token": token, "x-amz-content-sha256": hashlib.sha256(body).hexdigest()}
    if payload is not None:
        headers["Content-Type"] = "application/json"
    status, _, text = http(method, f"{SITE}/api{path}", headers, body if payload is not None else None)
    try:
        return status, (json.loads(text) if text else {}), text
    except json.JSONDecodeError:
        return status, {"raw": text[:200]}, text


def graph(token: str, **query) -> tuple[int, dict, str]:
    return api(token, "GET", "/graph" + (f"?{urllib.parse.urlencode(query)}" if query else ""))


_rpc_id = 0


def tool(key: str, name: str, **args) -> tuple[bool, str]:
    """Calls an MCP tool; returns (isError, text)."""
    global _rpc_id
    out = None
    for method, params in (("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                           "clientInfo": {"name": "graph-probe", "version": "1"}}),
                           ("tools/call", {"name": name, "arguments": args})):
        _rpc_id += 1
        headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
                   "MCP-Protocol-Version": "2025-06-18", "Authorization": f"Bearer {key}"}
        body = json.dumps({"jsonrpc": "2.0", "id": _rpc_id, "method": method, "params": params}).encode()
        _, resp_headers, text = http("POST", MCP_URL, headers, body)
        if "text/event-stream" in {k.lower(): v for k, v in resp_headers.items()}.get("content-type", ""):
            text = "\n".join(line[5:].strip() for line in text.splitlines() if line.startswith("data:"))
        out = json.loads(text) if text else {}
    result = out.get("result") or {}
    texts = "\n".join(c.get("text", "") for c in result.get("content", []))
    return bool(result.get("isError")) or "error" in out, texts or json.dumps(out)[:300]


def token_for(k: str) -> str:
    user = Cognito(POOL, CLIENT, username=EMAIL[k], user_pool_region=REGION)
    user.authenticate(password=PASSWORD[k])
    return user.id_token


def new_key(token: str, k: str) -> str:
    status, body, _ = api(token, "POST", "/mcp-keys", {"name": "graph-probe", "expiresInDays": 30, "password": PASSWORD[k]})
    assert status == 201, f"key creation failed: {status} {body}"
    return body["key"]


def invoke_graph(event: dict) -> dict:
    res = lam.invoke(FunctionName=GRAPH_FN, Payload=json.dumps(event).encode())
    text = res["Payload"].read().decode()
    assert "FunctionError" not in res, f"GraphFn failed: {text[:300]}"
    return json.loads(text)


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


def join(k: str, group: str) -> None:
    if group not in created["groups"]:
        cognito.create_group(UserPoolId=POOL, GroupName=group)
        created["groups"].append(group)
    cognito.admin_add_user_to_group(UserPoolId=POOL, Username=EMAIL[k], GroupName=group)


def triples(mid: str, start: str, own: str, quote: str) -> list[str]:
    """The shape buildMeetingGraph writes: entities, one confirmed assertion, its plain triple."""
    rdf, rdfs, skos = "http://www.w3.org/1999/02/22-rdf-syntax-ns#", "http://www.w3.org/2000/01/rdf-schema#", "http://www.w3.org/2004/02/skos/core#"
    prov, xsd, ont = "http://www.w3.org/ns/prov#", "http://www.w3.org/2001/XMLSchema#", "urn:mn:ont:"
    meeting, node = f"<urn:mn:id:meeting:{mid}>", f"<urn:mn:id:assertion:{mid}:0>"
    account, workload = f"<urn:mn:id:account:{own}>", f"<urn:mn:id:workload:{COMMON}>"
    return [
        f"{meeting} <{rdf}type> <{ont}Meeting> .",
        f'{meeting} <{rdfs}label> "graph probe"@ko .',
        f'{meeting} <{ont}heldOn> "{start}"^^<{xsd}dateTime> .',
        f"{account} <{rdf}type> <{ont}Account> .",
        f'{account} <{skos}prefLabel> "{own}" .',
        f"{account} <{prov}wasDerivedFrom> {meeting} .",
        f"{workload} <{rdf}type> <{ont}Workload> .",
        f'{workload} <{skos}prefLabel> "{COMMON}" .',
        f"{workload} <{prov}wasDerivedFrom> {meeting} .",
        f"{node} <{rdf}type> <{ont}Assertion> .",
        f"{node} <{ont}subject> {account} .",
        f"{node} <{ont}predicate> <{ont}operates> .",
        f"{node} <{ont}object> {workload} .",
        f'{node} <{ont}quote> "{quote}"@ko .',
        f'{node} <{ont}basis> "stated" .',
        f'{node} <{ont}verified> "true"^^<{xsd}boolean> .',
        f'{node} <{ont}atSec> "5"^^<{xsd}integer> .',
        f"{node} <{prov}wasDerivedFrom> {meeting} .",
        f"{account} <{ont}operates> {workload} .",
    ]


def make_meeting(team: str, owner: str, owner_email: str, label: str, in_graph: bool = True) -> dict:
    """A DONE meeting with its graph in Neptune; in_graph=False leaves graphStatus unset."""
    mid = ulid()
    start = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - 3600))
    own, quote = f"probe-{label}-{STAMP}", f"PROBE-QUOTE-{label}-{STAMP}"
    item = {
        "pk": f"MEETING#{mid}", "sk": "META", "meetingId": mid, "teamId": team, "teams": [team],
        "owner": owner, "ownerEmail": owner_email, "title": f"그래프 격리 검사 {label}", "startUtc": start,
        "status": "DONE", "durationSec": 60, "gsi1pk": f"TEAM#{team}", "gsi1sk": f"START#{start}",
        "createdAt": start, "updatedAt": start,
    }
    if in_graph:
        item["graphStatus"] = "DONE"
    created["meetings"].append(mid)
    invoke_graph({"op": "put", "meetingId": mid, "triples": triples(mid, start, own, quote)})
    ddb.put_item(Item=item)
    return {"id": mid, "own": own, "quote": quote}


def cleanup() -> None:
    for mid in created["meetings"]:
        try:
            invoke_graph({"op": "drop", "meetingId": mid})
        except Exception as e:  # keep cleaning the rest
            print(f"could not drop graph {mid}: {e}")
        res = ddb.query(KeyConditionExpression="pk = :p", ExpressionAttributeValues={":p": f"MEETING#{mid}"})
        for item in res["Items"]:
            ddb.delete_item(Key={"pk": item["pk"], "sk": item["sk"]})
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

def evidence_of(g: dict, name: str) -> set[str]:
    ids = {n["id"] for n in g.get("nodes", []) if n["name"] == name}
    return {e.get("quote", "") for edge in g.get("edges", []) if edge["target"] in ids or edge["source"] in ids
            for e in edge["evidence"]}


def names(g: dict) -> set[str]:
    return {n["name"] for n in g.get("nodes", [])}


def main() -> int:
    sub_a, sub_b = make_user("a"), make_user("b")
    join("a", f"team-{T1}")
    join("a", f"team-{T2}")
    join("b", f"team-{T2}")
    # B tries to reach A's private meetings by naming a group after A's personal team.
    join("b", f"team-personal-{sub_a}")

    m = {
        "t1": make_meeting(T1, sub_a, EMAIL["a"], "t1"),
        "t2": make_meeting(T2, sub_b, EMAIL["b"], "t2"),
        "priv": make_meeting(f"personal-{sub_a}", sub_a, EMAIL["a"], "priv"),
        "t3": make_meeting(T3, "nobody", "nobody@example.invalid", "t3"),       # no test user's team
        "stale": make_meeting(T1, sub_a, EMAIL["a"], "stale", in_graph=False),  # facts exist, not marked
    }
    quotes = {k: v["quote"] for k, v in m.items()}
    token_a, token_b = token_for("a"), token_for("b")

    # -- the store itself is not reachable from outside
    endpoint = boto3.client("neptune", region_name=REGION).describe_db_clusters(
        DBClusterIdentifier=CLUSTER)["DBClusters"][0]["Endpoint"]
    try:
        socket.create_connection((endpoint, 8182), timeout=5).close()
        reachable = True
    except OSError:
        reachable = False
    check("Neptune is not reachable from the internet", not reachable)

    # -- A: everything A may read, and nothing else
    status, g, raw = graph(token_a)
    check("A: 200", status == 200, str(status))
    got = evidence_of(g, COMMON)
    check("A: the shared entity is one node", sum(1 for n in g.get("nodes", []) if n["name"] == COMMON) == 1)
    check("A: its evidence comes from A's team, B's team and A's private meeting",
          {quotes["t1"], quotes["t2"], quotes["priv"]} <= got, ",".join(sorted(got)))
    check("A: nothing from a team A is not in", quotes["t3"] not in raw and m["t3"]["id"] not in raw and m["t3"]["own"] not in raw)
    check("A: facts of a meeting not marked as extracted stay out", quotes["stale"] not in raw and m["stale"]["own"] not in raw)
    check("A: that meeting is counted as pending", g.get("pending") == 1, str(g.get("pending")))
    check("A: the meetings listed are the readable ones",
          {x["meetingId"] for x in g.get("meetings", [])} == {m["t1"]["id"], m["t2"]["id"], m["priv"]["id"]})

    _, g, raw = graph(token_a, team=T1)
    check("A, team scope: only that team's meetings",
          evidence_of(g, COMMON) == {quotes["t1"]} and m["t2"]["own"] not in raw and m["priv"]["own"] not in raw,
          ",".join(sorted(evidence_of(g, COMMON))))
    _, g, raw = graph(token_a, team="personal")
    check("A, 나만 보기: only the private meeting", evidence_of(g, COMMON) == {quotes["priv"]})

    # -- B: B's team only
    status, g, raw = graph(token_b)
    check("B: sees B's team's facts", status == 200 and evidence_of(g, COMMON) == {quotes["t2"]},
          ",".join(sorted(evidence_of(g, COMMON))))
    check("B: none of A's team or private facts, not even their ids",
          all(s not in raw for s in (quotes["t1"], quotes["priv"], m["t1"]["own"], m["priv"]["own"], m["t1"]["id"], m["priv"]["id"])))
    status, _, _ = graph(token_b, team=T1)
    check("B: naming a team B is not in is refused", status == 403, str(status))
    status, g, raw = graph(token_b, team=f"personal-{sub_a}")
    check("B: a forged personal group grants nothing", status == 403 and quotes["priv"] not in raw, str(status))
    _, g, _ = graph(token_b, team="personal")
    check("B: B's own 나만 보기 is empty", not g.get("nodes"), f"{len(g.get('nodes', []))} nodes")

    # -- sharing opens and closes the graph with the meeting
    status, _, _ = api(token_a, "PATCH", f"/meetings/{m['t1']['id']}", {"teams": [T1, T2]})
    _, g, _ = graph(token_b)
    check("shared into B's team: B sees its facts", status == 200 and quotes["t1"] in evidence_of(g, COMMON), str(status))
    status, _, _ = api(token_a, "PATCH", f"/meetings/{m['t1']['id']}", {"teams": [T1]})
    _, g, raw = graph(token_b)
    check("unshared: gone on the next call", status == 200 and quotes["t1"] not in raw, str(status))

    # -- MCP: the same rule through the tools
    key_a, key_b = new_key(token_a, "a"), new_key(token_b, "b")
    err, out = tool(key_a, "search_graph", query=COMMON)
    check("MCP A: search_graph finds the shared entity", not err and COMMON in out, out[:200])
    try:
        entity_id = next(r["entity_id"] for r in json.loads(out)["results"] if r["name"] == COMMON)
    except (ValueError, KeyError, StopIteration):
        entity_id = f"urn:mn:id:workload:{COMMON}"
    check("MCP A: search_graph gives the entity's id", entity_id == f"urn:mn:id:workload:{COMMON}", entity_id)
    err, out = tool(key_a, "graph_connections", entity_id=entity_id)
    check("MCP A: graph_connections carries A's evidence",
          not err and all(quotes[k] in out for k in ("t1", "t2", "priv")), out[:200])
    check("MCP A: and nothing from elsewhere", quotes["t3"] not in out and quotes["stale"] not in out)
    err, out = tool(key_b, "graph_connections", entity_id=entity_id)
    check("MCP B: graph_connections carries B's evidence only",
          not err and quotes["t2"] in out and all(quotes[k] not in out for k in ("t1", "priv", "t3", "stale")), out[:200])
    err, out = tool(key_b, "search_graph", query=m["t1"]["own"])
    try:
        hits = json.loads(out)["results"]
    except (ValueError, KeyError):
        hits = None
    check("MCP B: cannot find A's team entity by name", not err and hits == [], out[:200])
    err, out = tool(key_b, "search_graph", query=COMMON, team=T1)
    check("MCP B: cannot name A's team", err, out[:200])

    # -- leaving a team ends access on the next call
    cognito.admin_remove_user_from_group(UserPoolId=POOL, Username=EMAIL["a"], GroupName=f"team-{T2}")
    _, g, raw = graph(token_a)
    check("A removed from B's team: B's team facts gone on the next call",
          quotes["t2"] not in raw and quotes["t1"] in evidence_of(g, COMMON))
    err, out = tool(key_a, "graph_connections", entity_id=entity_id)
    check("…through MCP too", quotes["t2"] not in out and quotes["t1"] in out, out[:200])

    # -- deleting a meeting deletes its facts
    status, _, _ = api(token_a, "DELETE", f"/meetings/{m['priv']['id']}")
    left = invoke_graph({"op": "subgraph", "meetingIds": [m["priv"]["id"]]})
    check("deleted meeting: its graph is dropped", status == 200 and not left.get("nodes"), f"{status}, {len(left.get('nodes', []))} nodes")
    return 0


if __name__ == "__main__":
    try:
        main()
    finally:
        cleanup()
    failed = [n for ok, n in results if not ok]
    print(f"\nRESULT: {len(results) - len(failed)}/{len(results)} passed")
    sys.exit(1 if failed else 0)
