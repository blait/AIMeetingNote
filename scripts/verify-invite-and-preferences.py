#!/usr/bin/env python3
"""
Checks, against the deployed API, that anyone can create a team, invite and save
scope colours, and that none of it reaches further than it should.

Team creation (POST /api/teams) is open to every signed-in user:
  - a new name → the team, with the creator as its first member, who can then
    invite into it; also for someone in no team yet
  - an existing team's name → refused, the creator not added to it
  - a name with a past — in the team registry, or only in the calendar index
    (a deleted team's meetings keep its id) → refused, no group created
  - a reserved (personal-) or malformed name → refused

Invitations (POST /api/invitations) are open to every signed-in user, so the
bounds are the point:
  - into a team the inviter is in → an account, in that team, not an admin
  - into a team the inviter is not in, or a team that does not exist → 403,
    and no group is created
  - asking for admin rights → ignored
  - an email that already has an account → refused, that account untouched

Scope colours (GET/PUT /api/preferences) are per user:
  - saved and read back, lower-cased
  - malformed ids, colours or shapes → 400
  - another user does not see them

Uses throwaway Cognito users and teams and removes everything it created,
including on failure.

Run: .venv/bin/python scripts/verify-invite-and-preferences.py
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import time
import urllib.error
import urllib.request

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
MINE, THEIRS, NONEXISTENT = f"probe-mine-{STAMP}", f"probe-theirs-{STAMP}", f"probe-none-{STAMP}"
NEW, FIRST, OLD, INDEXED = (f"probe-{k}-{STAMP}" for k in ("new", "first", "old", "idx"))
FAKE_SHARE = {"pk": f"MEETING#PROBE{STAMP}", "sk": f"SHARE#{INDEXED}"}
created = {"users": [], "groups": [], "subs": []}
failures = 0


def check(name: str, ok: bool, detail: object = "") -> None:
    global failures
    failures += not ok
    print(f"{'PASS' if ok else 'FAIL'}  {name}{'' if ok else f'  ({detail})'}")


def call(token: str, method: str, path: str, payload=None) -> tuple[int, dict]:
    body = json.dumps(payload).encode() if payload is not None else b""
    headers = {"X-Id-Token": token, "x-amz-content-sha256": hashlib.sha256(body).hexdigest()}
    if payload is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{SITE}/api{path}", data=body if payload is not None else None,
                                 method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def make_user(label: str, group: str | None) -> tuple[str, str, str]:
    email = f"probe-{label}-{STAMP}@example.invalid"
    password = f"Probe!{secrets.token_hex(6)}Aa1"
    cognito.admin_create_user(UserPoolId=POOL, Username=email, MessageAction="SUPPRESS",
                              UserAttributes=[{"Name": "email", "Value": email},
                                              {"Name": "email_verified", "Value": "true"}])
    cognito.admin_set_user_password(UserPoolId=POOL, Username=email, Password=password, Permanent=True)
    created["users"].append(email)
    if group:
        cognito.admin_add_user_to_group(UserPoolId=POOL, Username=email, GroupName=f"team-{group}")
    sub = next(a["Value"] for a in cognito.admin_get_user(UserPoolId=POOL, Username=email)["UserAttributes"]
               if a["Name"] == "sub")
    created["subs"].append(sub)
    user = Cognito(POOL, CLIENT, username=email, user_pool_region=REGION)
    user.authenticate(password=password)
    return email, sub, user.id_token


def groups_of(email: str) -> list[str]:
    return [g["GroupName"] for g in cognito.admin_list_groups_for_user(UserPoolId=POOL, Username=email)["Groups"]]


def group_exists(name: str) -> bool:
    try:
        cognito.get_group(UserPoolId=POOL, GroupName=name)
        return True
    except cognito.exceptions.ResourceNotFoundException:
        return False


def main() -> None:
    for team in (MINE, THEIRS):
        cognito.create_group(UserPoolId=POOL, GroupName=f"team-{team}")
        created["groups"].append(f"team-{team}")
    inviter_email, _, inviter = make_user("inviter", MINE)
    _, _, bystander = make_user("bystander", THEIRS)

    # ---------------------------------------------------------------- invitations
    invitee = f"probe-invitee-{STAMP}@example.invalid"
    status, body = call(inviter, "POST", "/invitations", {"email": invitee, "teamId": MINE})
    if status == 201:
        created["users"].append(invitee)
    check("a member invites into their own team (201, temporary password returned)",
          status == 201 and len(body.get("user", {}).get("temporaryPassword", "")) >= 12, (status, body))
    check("…and the account is in that team and nothing else",
          status == 201 and groups_of(invitee) == [f"team-{MINE}"], groups_of(invitee) if status == 201 else None)

    status, body = call(inviter, "POST", "/invitations", {"email": f"probe-x-{STAMP}@example.invalid", "teamId": THEIRS})
    check("inviting into a team the inviter is not in → 403", status == 403, (status, body))
    status, body = call(inviter, "POST", "/invitations", {"email": f"probe-y-{STAMP}@example.invalid", "teamId": NONEXISTENT})
    check("inviting into a team that does not exist → 403, and no group appears",
          status == 403 and not group_exists(f"team-{NONEXISTENT}"), (status, body))

    elevated = f"probe-admin-{STAMP}@example.invalid"
    status, body = call(inviter, "POST", "/invitations", {"email": elevated, "teamId": MINE, "asAdmin": True})
    if status == 201:
        created["users"].append(elevated)
    check("asking for admin rights is ignored", status == 201 and "admins" not in groups_of(elevated),
          (status, groups_of(elevated) if status == 201 else body))

    before = groups_of(inviter_email)
    status, body = call(bystander, "POST", "/invitations", {"email": inviter_email, "teamId": THEIRS})
    check("an email that already has an account → refused, its teams untouched",
          status == 400 and groups_of(inviter_email) == before, (status, body, groups_of(inviter_email)))
    check("the account list stays admin-only", call(inviter, "GET", "/admin/users")[0] == 403)

    # ---------------------------------------------------------------- preferences
    status, body = call(inviter, "GET", "/preferences")
    check("no colours saved yet → empty map", status == 200 and body == {"scopeColors": {}}, (status, body))
    colors = {MINE: "#12AB9F", "personal": "#d9a13a", "some-other-team": "#000000"}
    status, body = call(inviter, "PUT", "/preferences", {"scopeColors": colors})
    check("colours are saved, lower-cased", status == 200 and body["scopeColors"][MINE] == "#12ab9f", (status, body))
    status, body = call(inviter, "GET", "/preferences")
    check("…and read back", status == 200 and body["scopeColors"] == {k: v.lower() for k, v in colors.items()}, body)
    for name, bad in [("a colour that is not #rrggbb", {MINE: "red"}), ("a scope id with spaces", {"Bad Key": "#123456"}),
                      ("a list instead of a map", ["#123456"]), ("a missing map", None)]:
        status, _ = call(inviter, "PUT", "/preferences", {"scopeColors": bad} if bad is not None else {})
        check(f"{name} → 400", status == 400, status)
    check("a rejected save leaves the saved colours alone",
          call(inviter, "GET", "/preferences")[1]["scopeColors"].get(MINE) == "#12ab9f")
    check("another user sees none of them", call(bystander, "GET", "/preferences")[1] == {"scopeColors": {}})

    # ---------------------------------------------------------------- teams
    status, body = call(inviter, "POST", "/teams", {"teamId": NEW.upper()})
    if status == 201:
        created["groups"].append(f"team-{NEW}")
    check("a member creates a new team (201, name lower-cased)", status == 201 and body.get("teamId") == NEW, (status, body))
    check("…and is its first member", f"team-{NEW}" in groups_of(inviter_email), groups_of(inviter_email))
    status, body = call(inviter, "POST", "/invitations", {"email": f"probe-newbie-{STAMP}@example.invalid", "teamId": NEW})
    if status == 201:
        created["users"].append(f"probe-newbie-{STAMP}@example.invalid")
    check("…and can invite into it right away", status == 201, (status, body))

    status, body = call(inviter, "POST", "/teams", {"teamId": THEIRS})
    check("an existing team's name → refused, the creator not added to it",
          status == 400 and f"team-{THEIRS}" not in groups_of(inviter_email), (status, body))

    table.put_item(Item={"pk": "TEAMS", "sk": f"TEAM#{OLD}", "teamId": OLD})
    status, body = call(inviter, "POST", "/teams", {"teamId": OLD})
    check("a name in the team registry (a deleted team) → refused, no group created",
          status == 400 and not group_exists(f"team-{OLD}"), (status, body))

    table.put_item(Item={**FAKE_SHARE, "gsi1pk": f"TEAM#{INDEXED}", "gsi1sk": "START#2020-01-01T00:00:00.000Z",
                         "meetingId": f"PROBE{STAMP}"})
    status, body = call(inviter, "POST", "/teams", {"teamId": INDEXED})
    check("a name only the calendar index remembers → refused, no group created",
          status == 400 and not group_exists(f"team-{INDEXED}"), (status, body))

    for name, bad in [("a reserved personal- name", f"personal-{STAMP}"), ("a malformed name", "Bad Name!"),
                      ("a one-character name", "x")]:
        status, _ = call(inviter, "POST", "/teams", {"teamId": bad})
        check(f"{name} → 400", status == 400, status)

    loner_email, _, loner = make_user("loner", None)
    status, body = call(loner, "POST", "/teams", {"teamId": FIRST})
    if status == 201:
        created["groups"].append(f"team-{FIRST}")
    check("someone in no team can start one, and is in it",
          status == 201 and groups_of(loner_email) == [f"team-{FIRST}"], (status, body))


def cleanup() -> None:
    for sub in created["subs"]:
        table.delete_item(Key={"pk": f"USER#{sub}", "sk": "PREFS"})
    for email in set(created["users"]):
        try:
            cognito.admin_delete_user(UserPoolId=POOL, Username=email)
        except cognito.exceptions.UserNotFoundException:
            pass
    table.delete_item(Key=FAKE_SHARE)
    for group in created["groups"] + [f"team-{t}" for t in (NONEXISTENT, NEW, FIRST, OLD, INDEXED)]:
        try:
            cognito.delete_group(UserPoolId=POOL, GroupName=group)
        except cognito.exceptions.ResourceNotFoundException:
            pass
    for team in (MINE, THEIRS, NONEXISTENT, NEW, FIRST, OLD, INDEXED):
        table.delete_item(Key={"pk": "TEAMS", "sk": f"TEAM#{team}"})
    left = [u for u in set(created["users"]) if _user_exists(u)]
    print(f"cleanup: {len(set(created['users']))} probe user(s) and {len(created['groups'])} probe team(s) removed; {len(left)} user(s) left")


def _user_exists(email: str) -> bool:
    try:
        cognito.admin_get_user(UserPoolId=POOL, Username=email)
        return True
    except cognito.exceptions.UserNotFoundException:
        return False


if __name__ == "__main__":
    try:
        main()
    finally:
        cleanup()
    print("\nAll team, invite and preference checks passed." if failures == 0 else f"\n{failures} check(s) failed.")
    raise SystemExit(1 if failures else 0)
