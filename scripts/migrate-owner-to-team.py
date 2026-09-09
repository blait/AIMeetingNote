#!/usr/bin/env python3
"""One-off migration: OWNER#<sub> calendar keys -> TEAM#<teamId>.

Written when meetings became team-scoped so colleagues could share a calendar.
Existing meetings had no team, so each is placed in its uploader's personal team
(`personal-<sub>`) — that preserves the previous visibility exactly, and an admin
can move them to a shared team afterwards.

Also seeds the TEAMS registry the reaper sweeps, and rewrites the OWNERS
registry rows the old reaper used.

Idempotent: meetings already carrying teamId are skipped.

Usage: python3 scripts/migrate-owner-to-team.py [--apply] [--team <teamId>]
       --team moves every migrated meeting into one shared team instead.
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
    parser.add_argument("--team", help="place all meetings in this shared team instead of personal ones")
    args = parser.parse_args()

    table = table_name()
    scanned = aws("dynamodb", "scan", "--table-name", table,
                  "--filter-expression", "begins_with(pk, :p)",
                  "--expression-attribute-values", '{":p":{"S":"MEETING#"}}')

    migrated = skipped = 0
    teams: set[str] = set()

    for item in scanned.get("Items", []):
        meeting_id = item["meetingId"]["S"]

        if "teamId" in item:
            skipped += 1
            continue

        owner = item.get("owner", {}).get("S")
        if not owner:
            print(f"  {meeting_id}: no owner — skipping, needs a look")
            skipped += 1
            continue

        team_id = args.team or f"personal-{owner}"
        start = item.get("startUtc", {}).get("S")
        if not start:
            print(f"  {meeting_id}: no startUtc — run migrate-rename-time-fields.py first")
            skipped += 1
            continue

        teams.add(team_id)
        print(f"  {meeting_id}: teamId={team_id}")

        if args.apply:
            subprocess.check_call([
                "aws", "dynamodb", "update-item", "--table-name", table, "--region", REGION,
                "--key", json.dumps({"pk": item["pk"], "sk": item["sk"]}),
                "--update-expression", "SET teamId = :t, gsi1pk = :g",
                "--expression-attribute-values", json.dumps({
                    ":t": {"S": team_id},
                    ":g": {"S": f"TEAM#{team_id}"},
                }),
            ])
        migrated += 1

    # The reaper iterates this registry; the old OWNERS rows are now dead.
    for team_id in sorted(teams):
        print(f"  register team {team_id}")
        if args.apply:
            subprocess.check_call([
                "aws", "dynamodb", "put-item", "--table-name", table, "--region", REGION,
                "--item", json.dumps({
                    "pk": {"S": "TEAMS"},
                    "sk": {"S": f"TEAM#{team_id}"},
                    "teamId": {"S": team_id},
                    "updatedAt": {"S": "migrated"},
                }),
            ])

    stale = aws("dynamodb", "query", "--table-name", table,
                "--key-condition-expression", "pk = :p",
                "--expression-attribute-values", '{":p":{"S":"OWNERS"}}')
    for row in stale.get("Items", []):
        print(f"  drop stale OWNERS row {row['sk']['S']}")
        if args.apply:
            subprocess.check_call([
                "aws", "dynamodb", "delete-item", "--table-name", table, "--region", REGION,
                "--key", json.dumps({"pk": row["pk"], "sk": row["sk"]}),
            ])

    verb = "migrated" if args.apply else "would migrate"
    print(f"\n{verb} {migrated}, skipped {skipped}")
    if not args.apply and migrated:
        print("Re-run with --apply to write.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
