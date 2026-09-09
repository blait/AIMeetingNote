#!/usr/bin/env python3
"""One-off migration: recStartUtc/recEndUtc -> startUtc/endUtc.

Written when recordings stopped being mapped onto external calendar events and
became the calendar entries themselves. Also drops the matchStatus and
matchCandidates attributes that the Google Calendar matcher used.

Idempotent: records already carrying startUtc are skipped.

Usage: python3 scripts/migrate-rename-time-fields.py [--apply]
"""
import argparse
import subprocess
import sys
import json

STACK = "MeetingSttStack"
REGION = "us-east-1"
OBSOLETE = ("matchStatus", "matchCandidates", "matchScore", "matchNote", "calendarEventId",
            "gsi2pk", "gsi2sk")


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
    args = parser.parse_args()

    table = table_name()
    scanned = aws("dynamodb", "scan", "--table-name", table,
                  "--filter-expression", "begins_with(pk, :p)",
                  "--expression-attribute-values", '{":p":{"S":"MEETING#"}}')

    migrated = skipped = 0
    for item in scanned.get("Items", []):
        meeting_id = item["meetingId"]["S"]

        if "startUtc" in item:
            skipped += 1
            continue
        if "recStartUtc" not in item:
            print(f"  {meeting_id}: no recStartUtc and no startUtc — skipping, needs a look")
            skipped += 1
            continue

        sets = ["startUtc = :s"]
        values = {":s": item["recStartUtc"]}
        if "recEndUtc" in item:
            sets.append("endUtc = :e")
            values[":e"] = item["recEndUtc"]

        removes = ["recStartUtc"] + (["recEndUtc"] if "recEndUtc" in item else [])
        removes += [f for f in OBSOLETE if f in item]

        expression = f"SET {', '.join(sets)} REMOVE {', '.join(removes)}"
        print(f"  {meeting_id}: {expression}")

        if args.apply:
            subprocess.check_call([
                "aws", "dynamodb", "update-item", "--table-name", table, "--region", REGION,
                "--key", json.dumps({"pk": item["pk"], "sk": item["sk"]}),
                "--update-expression", expression,
                "--expression-attribute-values", json.dumps(values),
            ])
        migrated += 1

    verb = "migrated" if args.apply else "would migrate"
    print(f"\n{verb} {migrated}, skipped {skipped}")
    if not args.apply and migrated:
        print("Re-run with --apply to write.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
