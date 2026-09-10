#!/usr/bin/env python3
"""Repairs meetings whose calendar index key does not match their team.

A bug in ingest wrote `gsi1pk = TEAM#<uploader-sub>` instead of
`TEAM#<teamId>`. Nothing queries that partition, so affected meetings vanished
from the list as soon as ingest touched them — the data was intact, just
unreachable.

Also offers to move meetings sitting in a personal team into a shared one, which
is how a recording uploaded before the user joined a team ends up invisible to
teammates.

Idempotent: records whose key already matches are skipped.

Usage:
  python3 scripts/repair-gsi-keys.py                      # dry run
  python3 scripts/repair-gsi-keys.py --apply
  python3 scripts/repair-gsi-keys.py --apply --move-personal-to blair
"""
import argparse
import json
import subprocess
import sys

STACK = "MeetingSttStack"
REGION = "us-east-1"


def aws(*args: str) -> dict:
    out = subprocess.check_output(["aws", *args, "--region", REGION, "--output", "json"], text=True)
    return json.loads(out) if out.strip() else {}


def table_name() -> str:
    res = aws("cloudformation", "describe-stacks", "--stack-name", STACK)
    for output in res["Stacks"][0]["Outputs"]:
        if output["OutputKey"] == "TableName":
            return output["OutputValue"]
    sys.exit("TableName output not found")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true", help="write changes (default: dry run)")
    parser.add_argument(
        "--move-personal-to",
        metavar="TEAM",
        help="also move meetings in a personal team into this shared team",
    )
    args = parser.parse_args()

    table = table_name()
    scanned = aws(
        "dynamodb", "scan", "--table-name", table,
        "--filter-expression", "begins_with(pk, :p)",
        "--expression-attribute-values", '{":p":{"S":"MEETING#"}}',
    )

    repaired = moved = ok = 0

    for item in scanned.get("Items", []):
        meeting_id = item["meetingId"]["S"]
        owner = item.get("owner", {}).get("S", "")
        team_id = item.get("teamId", {}).get("S") or f"personal-{owner}"
        start = item.get("startUtc", {}).get("S")
        current_pk = item.get("gsi1pk", {}).get("S", "")

        if not start:
            print(f"  {meeting_id}: no startUtc — skipping")
            continue

        # Optionally promote a private meeting into a shared team.
        target_team = team_id
        is_move = False
        if args.move_personal_to and team_id.startswith("personal-"):
            target_team = args.move_personal_to.strip().lower()
            is_move = True

        expected_pk = f"TEAM#{target_team}"
        if current_pk == expected_pk and not is_move:
            ok += 1
            continue

        print(f"  {meeting_id} ({start[:19]})")
        print(f"      teamId : {team_id}" + (f"  ->  {target_team}" if is_move else ""))
        print(f"      gsi1pk : {current_pk or '(none)'}  ->  {expected_pk}")

        if args.apply:
            subprocess.check_call([
                "aws", "dynamodb", "update-item", "--table-name", table, "--region", REGION,
                "--key", json.dumps({"pk": item["pk"], "sk": item["sk"]}),
                "--update-expression", "SET gsi1pk = :p, gsi1sk = :s, teamId = :t",
                "--expression-attribute-values", json.dumps({
                    ":p": {"S": expected_pk},
                    ":s": {"S": f"START#{start}"},
                    ":t": {"S": target_team},
                }),
            ])
        if is_move:
            moved += 1
        else:
            repaired += 1

    verb = "repaired" if args.apply else "would repair"
    print(f"\n{verb} {repaired}, moved {moved}, already correct {ok}")
    if not args.apply and (repaired or moved):
        print("Re-run with --apply to write.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
