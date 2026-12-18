#!/usr/bin/env python3
"""
Proves the to-do list shows and lets each user change only tasks they may see, and
that tasks follow their meeting: shared with it, unshared with it, deleted with it.
Also runs one real extraction on a synthetic meeting to check the model's task
reaches the list with its quote and a relative deadline turned into a date, and
that a re-extraction leaves a person's edit alone.

Throwaway users and teams; synthetic meetings (S3 + DynamoDB, never under uploads/,
so no pipeline runs). Everything is removed at the end, pass or fail.

    .venv/bin/python scripts/verify-task-isolation.py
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
from boto3.dynamodb.conditions import Key
from botocore.config import Config
from pycognito import Cognito

STACK = os.environ.get("STACK", "MeetingSttStack")
REGION = os.environ.get("AWS_REGION", "us-east-1")
CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

cfn = boto3.client("cloudformation", region_name=REGION)
outputs = {o["OutputKey"]: o["OutputValue"] for o in cfn.describe_stacks(StackName=STACK)["Stacks"][0]["Outputs"]}
SITE = outputs["SiteUrl"].rstrip("/")
POOL, CLIENT, TABLE, BUCKET = outputs["UserPoolId"], outputs["UserPoolClientId"], outputs["TableName"], outputs["DataBucket"]
resources = [r for p in cfn.get_paginator("list_stack_resources").paginate(StackName=STACK) for r in p["StackResourceSummaries"]]
TASKS_FN = next(r["PhysicalResourceId"] for r in resources
                if r["LogicalResourceId"].startswith("TaskExtractFn") and r["ResourceType"] == "AWS::Lambda::Function")

cognito = boto3.client("cognito-idp", region_name=REGION)
ddb = boto3.resource("dynamodb", region_name=REGION).Table(TABLE)
s3 = boto3.client("s3", region_name=REGION)
lam = boto3.client("lambda", region_name=REGION, config=Config(read_timeout=330, retries={"max_attempts": 0}))

STAMP = str(int(time.time()))
T1, T2, T3 = (f"taskprobe{STAMP}{s}" for s in "abc")
EMAIL = {k: f"task-probe-{k}-{STAMP}@example.invalid" for k in "ab"}
PASSWORD = {k: f"Probe!{secrets.token_hex(6)}Aa1" for k in "ab"}
mark = lambda label: f"zq{label}{STAMP}"

results: list[tuple[bool, str]] = []
created: dict[str, list] = {"users": [], "groups": [], "meetings": [], "scopes": []}


def check(name, ok, detail=""):
    results.append((ok, name))
    print(f"{'PASS' if ok else 'FAIL'}  {name}{f' ({detail})' if detail and not ok else ''}")


def ulid(ms=None):
    n = (int((ms if ms is not None else time.time() * 1000)) << 80) | secrets.randbits(80)
    return "".join(CROCKFORD[(n >> (5 * i)) & 31] for i in range(25, -1, -1))


def http(method, url, headers, body=None):
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def api(token, method, path, payload=None):
    body = json.dumps(payload).encode() if payload is not None else b""
    headers = {"X-Id-Token": token, "x-amz-content-sha256": hashlib.sha256(body).hexdigest()}
    if payload is not None:
        headers["Content-Type"] = "application/json"
    status, text = http(method, f"{SITE}/api{path}", headers, body if payload is not None else None)
    try:
        return status, json.loads(text) if text else {}
    except json.JSONDecodeError:
        return status, {"raw": text[:200]}


def titles(token, **q):
    status, body = api(token, "GET", "/tasks" + (f"?{urllib.parse.urlencode(q)}" if q else ""))
    return status, {t["title"]: t for t in body.get("tasks", [])}


def task_path(t):
    return f"/tasks/{urllib.parse.quote(t['home'], safe='')}/{urllib.parse.quote(t['taskId'], safe='')}"


def token_for(k):
    u = Cognito(POOL, CLIENT, username=EMAIL[k], user_pool_region=REGION)
    u.authenticate(password=PASSWORD[k])
    return u.id_token


def make_user(k):
    cognito.admin_create_user(UserPoolId=POOL, Username=EMAIL[k], MessageAction="SUPPRESS",
                              UserAttributes=[{"Name": "email", "Value": EMAIL[k]}, {"Name": "email_verified", "Value": "true"}])
    cognito.admin_set_user_password(UserPoolId=POOL, Username=EMAIL[k], Password=PASSWORD[k], Permanent=True)
    created["users"].append(EMAIL[k])
    return next(a["Value"] for a in cognito.admin_get_user(UserPoolId=POOL, Username=EMAIL[k])["UserAttributes"] if a["Name"] == "sub")


def join(k, group):
    if group not in created["groups"]:
        cognito.create_group(UserPoolId=POOL, GroupName=group)
        created["groups"].append(group)
    cognito.admin_add_user_to_group(UserPoolId=POOL, Username=EMAIL[k], GroupName=group)


def make_meeting(team, owner, label, start=None, note="", talk=None):
    mid = ulid()
    start = start or time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - 3600))
    created["meetings"].append(mid)
    s3.put_object(Bucket=BUCKET, Key=f"notes/{mid}/note.md", Body=(note or f"## 요약\n{label}").encode(), ContentType="text/markdown; charset=utf-8")
    s3.put_object(Bucket=BUCKET, Key=f"transcripts/{mid}/dialogue.json", ContentType="application/json",
                  Body=json.dumps({"turns": talk or [{"speaker": "spk_0", "startSec": 5, "text": label}], "speakers": ["spk_0", "spk_1"]}).encode())
    ddb.put_item(Item={
        "pk": f"MEETING#{mid}", "sk": "META", "meetingId": mid, "teamId": team, "teams": [team], "owner": owner,
        "title": f"할 일 검사 {label}", "startUtc": start, "status": "DONE", "noteKey": f"notes/{mid}/note.md",
        "dialogueKey": f"transcripts/{mid}/dialogue.json", "durationSec": 60, "gsi1pk": f"TEAM#{team}", "gsi1sk": f"START#{start}",
        "createdAt": start, "updatedAt": start, "tasksExtractedAt": start, "tasksStatus": "DONE",
    })
    return mid


def ai_task(mid, title):
    tid = ulid()
    now = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
    ddb.put_item(Item={"pk": f"MEETING#{mid}", "sk": f"TASK#{tid}", "taskId": tid, "home": f"m.{mid}", "meetingId": mid,
                       "title": title, "status": "open", "source": "ai", "account": "프로브고객", "createdAt": now, "updatedAt": now})
    return tid


def cleanup():
    for mid in created["meetings"]:
        for item in ddb.query(KeyConditionExpression=Key("pk").eq(f"MEETING#{mid}"))["Items"]:
            ddb.delete_item(Key={"pk": item["pk"], "sk": item["sk"]})
        for key in (f"notes/{mid}/note.md", f"transcripts/{mid}/dialogue.json"):
            s3.delete_object(Bucket=BUCKET, Key=key)
    for scope in set(created["scopes"]):
        for item in ddb.query(KeyConditionExpression=Key("pk").eq(f"SCOPE#{scope}"))["Items"]:
            ddb.delete_item(Key={"pk": item["pk"], "sk": item["sk"]})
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
    priv_a = f"personal-{sub_a}"
    created["scopes"] += [T1, T2, T3, priv_a, f"personal-{sub_b}"]
    join("a", f"team-{T1}")
    join("a", f"team-{T2}")
    join("b", f"team-{T2}")
    join("b", f"team-{priv_a}")  # forged: B names a group after A's private scope

    m = {k: make_meeting(team, sub_a if k != "t2" else sub_b, k) for k, team in
         (("t1", T1), ("t2", T2), ("priv", priv_a), ("t3", T3))}
    for k in m:
        ai_task(m[k], mark(k))
    ta, tb = token_for("a"), token_for("b")

    s, body = api(ta, "POST", "/tasks", {"title": mark("handT1"), "scope": T1, "account": "프로브고객", "dueDate": "2026-12-31"})
    check("A adds a task by hand to a team", s == 201 and body["task"]["home"] == f"s.{T1}", f"{s} {body}")
    s, _ = api(ta, "POST", "/tasks", {"title": mark("handPriv"), "scope": "personal"})
    check("A adds a task to 나만 보기", s == 201, str(s))
    s, _ = api(tb, "POST", "/tasks", {"title": mark("handT2"), "scope": T2})
    check("B adds a task to the shared team", s == 201, str(s))

    # -- who sees what
    s, got = titles(ta)
    want_a = {mark(x) for x in ("t1", "t2", "priv", "handT1", "handPriv", "handT2")}
    check("A sees exactly the tasks of A's teams, A's private meeting and A's own scope", s == 200 and set(got) >= want_a and mark("t3") not in got, sorted(set(got) & (want_a | {mark('t3')})))
    s, got = titles(ta, team=T1)
    check("A, one team: that team's tasks only", set(got) & want_a == {mark("t1"), mark("handT1")}, sorted(set(got) & want_a))
    s, got = titles(ta, team="personal")
    check("A, 나만 보기: private tasks only", set(got) & want_a == {mark("priv"), mark("handPriv")}, sorted(set(got) & want_a))
    s, got_b = titles(tb)
    check("B sees only the shared team's tasks", set(got_b) & (want_a | {mark("t3")}) == {mark("t2"), mark("handT2")}, sorted(set(got_b) & (want_a | {mark('t3')})))
    s, _ = titles(tb, team=T1)
    check("B cannot name a team B is not in", s == 403, str(s))
    s, _ = titles(tb, team=priv_a)
    check("B's forged personal group grants nothing", s == 403, str(s))

    # -- who may change what
    _, all_a = titles(ta)
    t_priv, t_t1, t_hand1 = all_a[mark("priv")], all_a[mark("t1")], all_a[mark("handT1")]
    s1, _ = api(tb, "PATCH", task_path(t_priv), {"title": "hacked"})
    s2, _ = api(tb, "DELETE", task_path(t_t1))
    s3_, _ = api(tb, "PATCH", task_path(t_hand1), {"status": "done"})
    check("B cannot edit, complete or delete A's tasks — and cannot tell they exist", (s1, s2, s3_) == (404, 404, 404), str((s1, s2, s3_)))
    s, _ = api(tb, "PATCH", f"/tasks/{urllib.parse.quote('s.' + priv_a, safe='')}/{t_priv['taskId']}", {"title": "x"})
    check("B cannot reach A's private scope through a forged group", s == 404, str(s))
    s1, _ = api(tb, "POST", "/tasks", {"title": "x", "scope": T1})
    s2, _ = api(tb, "POST", "/tasks", {"title": "x", "scope": priv_a})
    check("B cannot add tasks to A's team or A's private scope", (s1, s2) == (403, 403), str((s1, s2)))
    s, _ = titles(ta)
    check("A's tasks are untouched", all_a[mark("priv")]["title"] == mark("priv") and mark("t1") in titles(ta)[1])

    # -- validation
    s1, _ = api(ta, "PATCH", task_path(t_t1), {"title": "  "})
    s2, _ = api(ta, "PATCH", task_path(t_t1), {"dueDate": "2026-02-30"})
    s3_, _ = api(ta, "PATCH", "/tasks/m.not-a-meeting/x", {"title": "x"})
    s4, _ = api(ta, "PATCH", task_path(t_t1), {"status": "maybe"})
    check("bad input is refused (empty title, impossible date, malformed address, unknown status)", (s1, s2, s3_, s4) == (400, 400, 404, 400), str((s1, s2, s3_, s4)))

    # -- editing and completing
    s, body = api(ta, "PATCH", task_path(t_t1), {"title": mark("t1edited"), "dueDate": "2027-01-05", "account": "다른고객", "project": "프로브", "assignee": "철수님", "detail": "내용"})
    t = body.get("task", {})
    check("A edits a task's details", s == 200 and t.get("title") == mark("t1edited") and t.get("dueDate") == "2027-01-05" and t.get("project") == "프로브" and t.get("editedAt"), f"{s} {t}")
    s, body = api(ta, "PATCH", task_path(t_t1), {"dueDate": None, "account": ""})
    check("clearing a field removes it", s == 200 and "dueDate" not in body["task"] and "account" not in body["task"], str(body.get("task")))
    s, body = api(ta, "PATCH", task_path(t_t1), {"status": "done"})
    check("completing records when", s == 200 and body["task"]["status"] == "done" and body["task"].get("completedAt"), str(body.get("task")))
    s, body = api(ta, "PATCH", task_path(t_t1), {"status": "open"})
    check("reopening clears it", s == 200 and body["task"]["status"] == "open" and "completedAt" not in body["task"], str(body.get("task")))
    s, _ = api(ta, "DELETE", task_path(all_a[mark("handPriv")]))
    check("A deletes a task", s == 200 and mark("handPriv") not in titles(ta)[1], str(s))

    # -- tasks follow the meeting
    api(ta, "PATCH", f"/meetings/{m['t1']}", {"teams": [T1, T2]})
    check("meeting shared into B's team: B sees its task", mark("t1edited") in titles(tb)[1])
    api(ta, "PATCH", f"/meetings/{m['t1']}", {"teams": [T1]})
    check("unshared: gone from B's list", mark("t1edited") not in titles(tb)[1])
    cognito.admin_remove_user_from_group(UserPoolId=POOL, Username=EMAIL["a"], GroupName=f"team-{T2}")
    _, got = titles(ta)
    check("A removed from B's team: that team's tasks gone from A's list", mark("t2") not in got and mark("handT2") not in got and mark("t1edited") in got)
    s, _ = api(ta, "DELETE", f"/meetings/{m['t1']}")
    left = ddb.query(KeyConditionExpression=Key("pk").eq(f"MEETING#{m['t1']}") & Key("sk").begins_with("TASK#"))["Items"]
    check("meeting deleted: its tasks are deleted from the table", s == 200 and not left, f"{s} {len(left)}")

    # -- one real extraction
    talk = [
        {"speaker": "spk_0", "startSec": 12, "text": "그럼 이번 회의에서 정할 건 리포트 일정이네요."},
        {"speaker": "spk_1", "startSec": 40, "text": f"제가 이번 주 금요일까지 {mark('report')} 리포트를 정리해서 공유드리겠습니다."},
        {"speaker": "spk_0", "startSec": 55, "text": "네 좋습니다. 감사합니다."},
    ]
    real = make_meeting(priv_a, sub_a, "real", start="2026-12-14T01:00:00.000Z", note="## 요약\n리포트 일정 논의", talk=talk)
    r = lam.invoke(FunctionName=TASKS_FN, Payload=json.dumps({"meetingId": real}).encode())
    out = r["Payload"].read().decode()
    _, got = titles(ta)
    found = [t for t in got.values() if t.get("meetingId") == real]
    t = found[0] if found else {}
    check("real extraction: the commitment becomes a task", "FunctionError" not in r and len(found) == 1, out[:200])
    check("…with its quote found in the transcript, at its time", t.get("atSec") == 40 and mark("report") in t.get("quote", ""), str(t))
    check("…and 「이번 주 금요일」 from a Monday meeting is that Friday", t.get("dueDate") == "2026-12-18" and "금요일" in t.get("dueText", ""), str(t.get("dueDate")))
    if t:
        api(ta, "PATCH", task_path(t), {"title": mark("kept-edit")})
        lam.invoke(FunctionName=TASKS_FN, Payload=json.dumps({"meetingId": real}).encode())["Payload"].read()
        again = [x for x in titles(ta)[1].values() if x.get("meetingId") == real]
        check("re-extraction keeps the person's edit and adds no duplicate", [x["title"] for x in again] == [mark("kept-edit")], [x["title"] for x in again])
    return 0


if __name__ == "__main__":
    try:
        main()
    finally:
        cleanup()
    failed = [n for ok, n in results if not ok]
    print(f"\nRESULT: {len(results) - len(failed)}/{len(results)} passed")
    sys.exit(1 if failed else 0)
