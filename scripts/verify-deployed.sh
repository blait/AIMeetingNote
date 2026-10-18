#!/usr/bin/env bash
#
# Asserts the security posture of the running deployment.
#
# These are the checks that matter most: the buckets and the API must be
# unreachable except through CloudFront with a valid Cognito token.
#
# Usage: COGNITO_ID_TOKEN=$(...) scripts/verify-deployed.sh
set -uo pipefail

STACK="${STACK:-MeetingSttStack}"
REGION="${AWS_REGION:-us-east-1}"

out() {
  aws cloudformation describe-stacks --stack-name "$STACK" --region "$REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

SITE_URL=$(out SiteUrl)
FURL=$(out ApiFunctionUrl)
SITE_BUCKET=$(out SiteBucket)
DATA_BUCKET=$(out DataBucket)
MCP_URL=$(out McpUrl)
MCP_ENDPOINT=https://$(out McpEndpointDomain)
DIST_HOST=${SITE_URL#https://}

pass=0
fail=0
check() {
  local name=$1 got=$2 want=$3
  if [[ "$got" == "$want" ]]; then
    echo "PASS  $name ($got)"
    ((pass++))
  else
    echo "FAIL  $name (got $got, want $want)"
    ((fail++))
  fi
}
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

echo "Verifying $SITE_URL"
echo

# The function URL is AWS_IAM, so only CloudFront (signing via OAC) may call it.
check "Lambda function URL rejects direct calls" "$(status "$FURL")" 403
check "API rejects requests with no token" "$(status "$SITE_URL/api/meetings")" 401
check "API rejects a malformed token" \
  "$(status -H 'X-Id-Token: not.a.jwt' "$SITE_URL/api/meetings")" 401
check "static site is reachable via CloudFront" "$(status "$SITE_URL/")" 200

# The MCP endpoint is IamAuth behind its own OAC, so the same holds for it. A
# well-formed key must not get past the endpoint directly either: the key is an
# application credential, CloudFront's signature is the network one.
MCP_BODY='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
mcp() { status -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d "$MCP_BODY" "$@"; }
FAKE_KEY="mtn_$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=' | cut -c1-43)"
check "MCP endpoint rejects direct calls" "$(mcp "$MCP_ENDPOINT/mcp")" 403
check "MCP endpoint rejects direct calls even with a key" \
  "$(mcp -H "Authorization: Bearer $FAKE_KEY" "$MCP_ENDPOINT/mcp")" 403
check "MCP asks for a key when none is sent" "$(mcp "$MCP_URL")" 401
check "MCP rejects an unknown key" "$(mcp -H "Authorization: Bearer $FAKE_KEY" "$MCP_URL")" 403
check "MCP serves POST only" "$(status -H "Authorization: Bearer $FAKE_KEY" "$MCP_URL")" 405

# Neither bucket may serve anything anonymously.
check "site bucket denies anonymous reads" \
  "$(status "https://$SITE_BUCKET.s3.amazonaws.com/index.html")" 403
check "data bucket denies anonymous reads" \
  "$(status "https://$DATA_BUCKET.s3.amazonaws.com/")" 403

if [[ -n "${COGNITO_ID_TOKEN:-}" ]]; then
  check "API accepts a valid token" \
    "$(status -H "X-Id-Token: $COGNITO_ID_TOKEN" "$SITE_URL/api/meetings")" 200
  check "unknown meeting ids are not readable" \
    "$(status -H "X-Id-Token: $COGNITO_ID_TOKEN" "$SITE_URL/api/meetings/01BOGUSBOGUSBOGUSBOGUSBOGU")" 404
else
  echo "SKIP  authenticated checks (set COGNITO_ID_TOKEN to include them)"
fi

echo
for bucket in "$SITE_BUCKET" "$DATA_BUCKET"; do
  flags=$(aws s3api get-public-access-block --bucket "$bucket" \
    --query 'PublicAccessBlockConfiguration' --output json 2>/dev/null |
    python3 -c 'import json,sys; print("all-true" if all(json.load(sys.stdin).values()) else "INCOMPLETE")')
  check "$bucket blocks all public access" "$flags" "all-true"
done

echo
echo "Note: the CloudFront and Cognito Hosted UI domains are publicly"
echo "resolvable by design. \"Public access blocked\" here means no public S3 and"
echo "no unauthenticated API — not an unguessable URL. Only the static shell is"
echo "served anonymously; every byte of data requires a valid token."
echo
if ((fail)); then
  echo "RESULT: $pass passed, $fail FAILED"
  exit 1
fi
echo "RESULT: all $pass checks passed"
