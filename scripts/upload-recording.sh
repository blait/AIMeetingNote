#!/usr/bin/env bash
#
# Uploads a recording through the deployed API, exactly as the browser does.
#
# Usage: scripts/upload-recording.sh "New Recording 4.m4a"
#
# Requires COGNITO_ID_TOKEN in the environment (see scripts/get-token.py) and
# SITE_URL, or it reads SITE_URL from the CloudFormation stack outputs.
set -euo pipefail

FILE="${1:?usage: $0 <audio-file>}"
[[ -f "$FILE" ]] || { echo "No such file: $FILE" >&2; exit 1; }

STACK="${STACK:-MeetingSttStack}"
REGION="${AWS_REGION:-us-east-1}"

if [[ -z "${SITE_URL:-}" ]]; then
  SITE_URL=$(aws cloudformation describe-stacks --stack-name "$STACK" --region "$REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='SiteUrl'].OutputValue" --output text)
fi
: "${COGNITO_ID_TOKEN:?set COGNITO_ID_TOKEN (see scripts/get-token.py)}"

BASENAME=$(basename "$FILE")
# Transcribe keys off MediaFormat, but the presigned PUT's Content-Type must
# match the signature exactly, so pick one value and reuse it throughout.
CONTENT_TYPE="${CONTENT_TYPE:-audio/m4a}"

body=$(printf '{"filename":%s,"contentType":"%s"}' \
  "$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$BASENAME")" "$CONTENT_TYPE")

# Lambda function URLs behind CloudFront OAC reject unsigned payloads, so the
# SHA-256 of the exact request body must be supplied.
hash=$(printf '%s' "$body" | shasum -a 256 | cut -d' ' -f1)

echo "Requesting a presigned upload for $BASENAME ..."
resp=$(curl -sS -X POST "$SITE_URL/api/uploads" \
  -H "X-Id-Token: $COGNITO_ID_TOKEN" \
  -H 'Content-Type: application/json' \
  -H "x-amz-content-sha256: $hash" \
  -d "$body")

read -r MEETING_ID URL SIGNED_TYPE <<<"$(python3 -c '
import json,sys
d = json.load(sys.stdin)
if "url" not in d:
    sys.exit(f"API error: {d}")
print(d["meetingId"], d["url"], d["contentType"])
' <<<"$resp")"

echo "meetingId: $MEETING_ID"
echo "Uploading $(du -h "$FILE" | cut -f1) ..."
# Content-Type must be byte-identical to what was signed.
curl -sS -X PUT "$URL" -H "Content-Type: $SIGNED_TYPE" --upload-file "$FILE" -w 'upload status=%{http_code}\n'

echo
echo "Pipeline started. Watch progress with:"
echo "  scripts/watch-meeting.sh $MEETING_ID"
