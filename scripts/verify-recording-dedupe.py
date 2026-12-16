#!/usr/bin/env python3
"""
Checks, against the deployed API, that one browser recording becomes one meeting.

The same recording was uploaded twice eight times before the server refused it:
the page offered a recording that was still uploading, and pressing its upload
button made a second meeting from identical audio. This drives POST /api/uploads
the way the browser does and checks every branch of the refusal:

  - the same recording again, before its audio arrives → the same meeting
  - two requests at once → the same meeting
  - after its audio arrived → 409 already_uploaded, naming that meeting
  - a different length (a partial copy) → a new meeting, never refused
  - a file picked from disk → never deduplicated
  - its meeting deleted → a new meeting

No audio is uploaded, so the pipeline never runs. "Audio arrived" is simulated by
moving the meeting past PENDING_UPLOAD in DynamoDB. Uses a throwaway Cognito user
and removes everything it created, including on failure.

Run: .venv/bin/python scripts/verify-recording-dedupe.py
Needs AWS credentials for the stack's account, and pycognito + boto3 in .venv.
"""
import hashlib
import json
import os
import secrets
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import boto3
from pycognito import Cognito

STACK = os.environ.get("STACK", "MeetingSttStack")
REGION = os.environ.get("AWS_REGION", "us-east-1")

outputs = {o["OutputKey"]: o["OutputValue"] for o in boto3.client("cloudformation", region_name=REGION)
           .describe_stacks(StackName=STACK)["Stacks"][0]["Outputs"]}
SITE, POOL, CLIENT = outputs["SiteUrl"].rstrip("/"), outputs["UserPoolId"], outputs["UserPoolClientId"]

cognito = boto3.client("cognito-idp", region_name=REGION)
table = boto3.resource("dynamodb", region_name=REGION).Table(outputs["TableName"])

STAMP = str(int(time.time()))
EMAIL = f"dedupe-probe-{STAMP}@example.invalid"
PASSWORD = f"Probe!{secrets.token_hex(6)}Aa1"
meetings: set[str] = set()
failures = 0


def check(name: str, ok: bool, detail: object = "") -> None:
    global failures
    failures += not ok
    print(f"{'PASS' if ok else 'FAIL'}  {name}{'' if ok else f'  ({detail})'}")


def upload(token: str, start: str, duration: float, source: str = "recorder") -> tuple[int, dict]:
    body = json.dumps({"filename": f"recording-{STAMP}.webm", "contentType": "audio/webm;codecs=opus",
                       "startUtc": start, "durationSec": duration, "timeSource": source}).encode()
    req = urllib.request.Request(f"{SITE}/api/uploads", data=body, method="POST", headers={
        "X-Id-Token": token, "Content-Type": "application/json",
        "x-amz-content-sha256": hashlib.sha256(body).hexdigest()})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            status, data = r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        status, data = e.code, json.loads(e.read() or b"{}")
    if data.get("meetingId"):
        meetings.add(data["meetingId"])
    return status, data


def claim_key(sub: str, start: str, duration: float) -> dict:
    return {"pk": f"RECORDING#{sub}#{start}#{duration:.3f}", "sk": "META"}


def main() -> None:
    cognito.admin_create_user(UserPoolId=POOL, Username=EMAIL, MessageAction="SUPPRESS",
                              UserAttributes=[{"Name": "email", "Value": EMAIL},
                                              {"Name": "email_verified", "Value": "true"}])
    cognito.admin_set_user_password(UserPoolId=POOL, Username=EMAIL, Password=PASSWORD, Permanent=True)
    sub = next(a["Value"] for a in cognito.admin_get_user(UserPoolId=POOL, Username=EMAIL)["UserAttributes"]
               if a["Name"] == "sub")
    user = Cognito(POOL, CLIENT, username=EMAIL, user_pool_region=REGION)
    user.authenticate(password=PASSWORD)
    token = user.id_token

    # Millisecond start instants, as the recorder reports them; one per case.
    base = int(time.time() * 1000) - 3_600_000
    start = [time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime((base + i * 60_000) / 1000)) + f".{(base + i) % 1000:03d}Z"
             for i in range(5)]

    s1, first = upload(token, start[0], 2797.214)
    check("a new recording makes a meeting (201)", s1 == 201 and first.get("url"), (s1, first))
    s2, again = upload(token, start[0], 2797.214)
    check("the same recording before its audio arrives → the same meeting (200)",
          s2 == 200 and again.get("meetingId") == first["meetingId"] and again.get("key") == first["key"], (s2, again))

    with ThreadPoolExecutor(4) as pool:
        racing = list(pool.map(lambda _: upload(token, start[1], 600.5), range(4)))
    ids = {d.get("meetingId") for _, d in racing}
    check("four requests at once → one meeting", len(ids) == 1 and sorted(s for s, _ in racing) == [200, 200, 200, 201],
          [(s, d.get("meetingId")) for s, d in racing])

    table.update_item(Key={"pk": f"MEETING#{first['meetingId']}", "sk": "META"},
                      UpdateExpression="SET #s = :s", ExpressionAttributeNames={"#s": "status"},
                      ExpressionAttributeValues={":s": "TRANSCRIBING"})
    s3_, dup = upload(token, start[0], 2797.214)
    check("after its audio arrived → 409 already_uploaded naming that meeting",
          s3_ == 409 and dup.get("code") == "already_uploaded" and dup.get("meetingId") == first["meetingId"], (s3_, dup))

    s4, partial = upload(token, start[0], 1200.0)
    check("a different length (a partial copy) → a new meeting, not refused",
          s4 == 201 and partial.get("meetingId") != first["meetingId"], (s4, partial))

    files = [upload(token, start[2], 300.0, source="user") for _ in range(2)]
    check("a file picked from disk is never deduplicated",
          [s for s, _ in files] == [201, 201] and files[0][1]["meetingId"] != files[1][1]["meetingId"], files)

    s5, gone = upload(token, start[3], 90.0)
    table.delete_item(Key={"pk": f"MEETING#{gone['meetingId']}", "sk": "META"})
    s6, inflight = upload(token, start[3], 90.0)
    check("its meeting missing within a minute of the claim → treated as in flight, same meeting",
          s6 == 200 and inflight.get("meetingId") == gone["meetingId"], (s6, inflight))
    table.update_item(Key=claim_key(sub, start[3], 90.0), UpdateExpression="SET createdAt = :c",
                      ExpressionAttributeValues={":c": "2020-01-01T00:00:00.000Z"})
    s7, fresh = upload(token, start[3], 90.0)
    check("its meeting deleted → uploading again makes a new meeting",
          s7 == 201 and fresh.get("meetingId") not in (None, gone["meetingId"]), (s7, fresh))
    s8, after = upload(token, start[3], 90.0)
    check("…and that new meeting is the one it maps to from then on",
          s8 == 200 and after.get("meetingId") == fresh["meetingId"], (s8, after))

    claim = table.get_item(Key=claim_key(sub, start[0], 2797.214)).get("Item", {})
    check("the claim expires on its own (ttl set, about 30 days out)",
          29 * 86400 < int(claim.get("ttl", 0)) - time.time() < 31 * 86400, claim.get("ttl"))


def cleanup() -> None:
    sub = None
    try:
        sub = next(a["Value"] for a in cognito.admin_get_user(UserPoolId=POOL, Username=EMAIL)["UserAttributes"]
                   if a["Name"] == "sub")
    except cognito.exceptions.UserNotFoundException:
        pass
    for mid in meetings:
        table.delete_item(Key={"pk": f"MEETING#{mid}", "sk": "META"})
    if sub:
        prefix = f"RECORDING#{sub}#"
        scan = table.scan(FilterExpression="begins_with(pk, :p)", ExpressionAttributeValues={":p": prefix},
                          ProjectionExpression="pk, sk")
        for item in scan["Items"]:
            table.delete_item(Key={"pk": item["pk"], "sk": item["sk"]})
        table.delete_item(Key={"pk": "TEAMS", "sk": f"TEAM#personal-{sub}"})
        cognito.admin_delete_user(UserPoolId=POOL, Username=EMAIL)
    left = [m for m in meetings if table.get_item(Key={"pk": f"MEETING#{m}", "sk": "META"}).get("Item")]
    print(f"cleanup: {len(meetings)} probe meeting(s) removed, {len(left)} left; probe user removed")


if __name__ == "__main__":
    try:
        main()
    finally:
        cleanup()
    print("\nAll recording-dedupe checks passed." if failures == 0 else f"\n{failures} check(s) failed.")
    raise SystemExit(1 if failures else 0)
