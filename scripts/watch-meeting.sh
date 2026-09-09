#!/usr/bin/env bash
#
# Follows a meeting through the pipeline.
#
# Usage: scripts/watch-meeting.sh <meetingId>
set -euo pipefail

MEETING_ID="${1:?usage: $0 <meetingId>}"
STACK="${STACK:-MeetingSttStack}"
REGION="${AWS_REGION:-us-east-1}"

TABLE="${TABLE:-$(aws cloudformation describe-stacks --stack-name "$STACK" --region "$REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='TableName'].OutputValue" --output text)}"

while :; do
  item=$(aws dynamodb get-item --table-name "$TABLE" --region "$REGION" \
    --key "{\"pk\":{\"S\":\"MEETING#$MEETING_ID\"},\"sk\":{\"S\":\"META\"}}" --output json)

  read -r status source start match reason <<<"$(python3 -c '
import json,sys
d = json.load(sys.stdin).get("Item")
if not d:
    sys.exit("no such meeting yet")
g = lambda k: d.get(k, {}).get("S", "-")
print(g("status"), g("timeSource"), g("recStartUtc"), g("matchStatus"), (g("failureReason") or "-")[:60])
' <<<"$item")"

  printf '%s  status=%-12s timeSource=%-7s recStart=%s match=%s\n' \
    "$(date +%H:%M:%S)" "$status" "$source" "$start" "$match"

  if [[ "$status" == "DONE" ]]; then
    echo "Done."
    exit 0
  fi
  if [[ "$status" == "FAILED" ]]; then
    echo "FAILED: $reason" >&2
    exit 1
  fi
  sleep 20
done
