#!/usr/bin/env python3
"""
Puts finished meetings into the knowledge graph: the ones written before the graph
existed, and any whose extraction failed. New meetings get there on their own,
right after their note is written.

Oldest first, so names already in a team's graph can be offered as hints to the
meetings after them. A few at a time, so the model is not throttled. Each meeting
is one model call: $0.25 median, $0.66 at most, 1-3 minutes (75 meetings, 2026-12, Claude Opus 5.5).

    .venv/bin/python scripts/backfill-graph.py --dry-run
    .venv/bin/python scripts/backfill-graph.py [--all] [--parallel 3] [MEETING_ID ...]

--all re-extracts meetings already in the graph too (their graphs are replaced).
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

import boto3
from botocore.config import Config

STACK = os.environ.get("STACK", "MeetingSttStack")
REGION = os.environ.get("AWS_REGION", "us-east-1")

cfn = boto3.client("cloudformation", region_name=REGION)
outputs = {o["OutputKey"]: o["OutputValue"] for o in cfn.describe_stacks(StackName=STACK)["Stacks"][0]["Outputs"]}
summaries = [r for p in cfn.get_paginator("list_stack_resources").paginate(StackName=STACK)
             for r in p["StackResourceSummaries"]]
EXTRACT_FN = next(r["PhysicalResourceId"] for r in summaries
                  if r["LogicalResourceId"].startswith("ExtractGraphFn") and r["ResourceType"] == "AWS::Lambda::Function")

table = boto3.resource("dynamodb", region_name=REGION).Table(outputs["TableName"])
# The function may run for up to 15 minutes; the call must wait that long and not retry.
lam = boto3.client("lambda", region_name=REGION,
                   config=Config(read_timeout=960, connect_timeout=10, retries={"max_attempts": 0}))


def meetings() -> list[dict]:
    items, kwargs = [], {"FilterExpression": "sk = :m", "ExpressionAttributeValues": {":m": "META"}}
    while True:
        page = table.scan(**kwargs)
        items += [i for i in page["Items"] if str(i.get("pk", "")).startswith("MEETING#")]
        if "LastEvaluatedKey" not in page:
            return sorted(items, key=lambda i: i.get("startUtc", ""))
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def extract(meeting_id: str) -> tuple[str, str]:
    started = time.time()
    res = lam.invoke(FunctionName=EXTRACT_FN, Payload=json.dumps({"meetingId": meeting_id}).encode())
    body = res["Payload"].read().decode()
    took = f"{time.time() - started:.0f}s"
    if "FunctionError" in res:
        return meeting_id, f"FAILED after {took}: {body[:200]}"
    item = table.get_item(Key={"pk": f"MEETING#{meeting_id}", "sk": "META"}).get("Item", {})
    counts = item.get("graphCounts", {})
    return meeting_id, (f"{item.get('graphStatus', '?')} in {took}: "
                        + ", ".join(f"{k} {int(v)}" for k, v in counts.items()))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("ids", nargs="*")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--parallel", type=int, default=3)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    # A record without meetingId or team is a leftover no one can read; skip it.
    done = [m for m in meetings() if m.get("status") == "DONE" and m.get("meetingId") and m.get("teamId")
            and (m.get("reconciledKey") or m.get("dialogueKey"))]
    if args.ids:
        todo = [m for m in done if m["meetingId"] in args.ids]
    else:
        todo = [m for m in done if args.all or m.get("graphStatus") != "DONE"]
    print(f"{len(done)} finished meetings, {len(todo)} to extract (function {EXTRACT_FN})")
    if args.dry_run or not todo:
        for m in todo:
            print(f"  {m['meetingId']}  {m.get('startUtc', '')[:10]}  {m.get('graphStatus', '-'):6}  {m.get('title', '')[:50]}")
        return 0

    failed = 0
    with ThreadPoolExecutor(max_workers=args.parallel) as pool:
        futures = [pool.submit(extract, m["meetingId"]) for m in todo]
        for n, f in enumerate(as_completed(futures), 1):
            mid, outcome = f.result()
            failed += outcome.startswith("FAILED")
            print(f"[{n}/{len(todo)}] {mid}  {outcome}", flush=True)
    print(f"\n{len(todo) - failed}/{len(todo)} extracted")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
