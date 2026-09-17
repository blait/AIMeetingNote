#!/usr/bin/env bash
#
# Proves that team scoping actually isolates data, using a throwaway user in a
# throwaway team. Creates it, checks the boundaries, and deletes it.
#
# The checks that matter: a user outside a team must not be able to read, edit,
# or delete its meetings, and a non-admin must not reach the admin routes.
#
# Usage: COGNITO_ID_TOKEN=<admin token> MEETING_ID=<existing id> \
#          scripts/verify-team-isolation.sh
#
# Requires pycognito (the SPA client only permits SRP):
#   python3 -m venv .venv && .venv/bin/pip install pycognito
set -uo pipefail

STACK="${STACK:-MeetingSttStack}"
REGION="${AWS_REGION:-us-east-1}"
PYTHON="${PYTHON:-.venv/bin/python}"

# Note: no apostrophes in these messages. Bash parses the text inside ${VAR:?...}
# for quoting, so a lone ' swallows the rest of the file and produces errors that
# point at unrelated lines.
: "${COGNITO_ID_TOKEN:?set COGNITO_ID_TOKEN to an admin ID token (see scripts/get-token.py)}"
: "${MEETING_ID:?set MEETING_ID to a meeting in your own team}"

out() {
  aws cloudformation describe-stacks --stack-name "$STACK" --region "$REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

SITE_URL=$(out SiteUrl)
POOL_ID=$(out UserPoolId)
CLIENT_ID=$(out UserPoolClientId)

PROBE_EMAIL="isolation-probe-$$@example.invalid"
PROBE_PASSWORD="Probe!$(date +%s)Aa"
PROBE_TEAM="probe-$$"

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

# Every mutating call needs the SHA-256 of its body; Lambda function URLs behind
# CloudFront OAC reject unsigned payloads.
sha() { printf '%s' "${1-}" | shasum -a 256 | cut -d' ' -f1; }

status_as() {
  token=$1
  method=$2
  path=$3
  body=${4:-}

  # Built as an array so an empty body adds no stray arguments.
  args=(-s -o /dev/null -w '%{http_code}' -X "$method" -H "X-Id-Token: $token")
  args+=(-H "x-amz-content-sha256: $(sha "$body")")
  if [[ -n "$body" ]]; then
    args+=(-H 'Content-Type: application/json' -d "$body")
  fi

  curl "${args[@]}" "$SITE_URL$path"
}

# Reading JSON through a temp file keeps Python quoting out of nested command
# substitutions, which is where this script previously broke.
TMP_JSON=$(mktemp)

count_meetings() {
  python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["meetings"]))' "$1"
}

read_field() {
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get(sys.argv[2], ""))' "$1" "$2"
}

# Group membership is an ID-token claim, so a token must be minted fresh after any
# group change.
probe_token() {
  "$PYTHON" "$(dirname "$0")/srp-token.py" \
    "$POOL_ID" "$CLIENT_ID" "$PROBE_EMAIL" "$PROBE_PASSWORD" "$REGION"
}

cleanup() {
  echo
  echo "Cleaning up the probe user and team…"
  aws cognito-idp admin-delete-user --user-pool-id "$POOL_ID" --region "$REGION" \
    --username "$PROBE_EMAIL" >/dev/null 2>&1
  aws cognito-idp delete-group --user-pool-id "$POOL_ID" --region "$REGION" \
    --group-name "team-$PROBE_TEAM" >/dev/null 2>&1
  rm -f "$TMP_JSON"
}
trap cleanup EXIT

echo "Creating a probe user in team-$PROBE_TEAM …"
aws cognito-idp admin-create-user --user-pool-id "$POOL_ID" --region "$REGION" \
  --username "$PROBE_EMAIL" \
  --user-attributes Name=email,Value="$PROBE_EMAIL" Name=email_verified,Value=true \
  --message-action SUPPRESS --temporary-password "$PROBE_PASSWORD" >/dev/null
aws cognito-idp admin-set-user-password --user-pool-id "$POOL_ID" --region "$REGION" \
  --username "$PROBE_EMAIL" --password "$PROBE_PASSWORD" --permanent
aws cognito-idp create-group --user-pool-id "$POOL_ID" --region "$REGION" \
  --group-name "team-$PROBE_TEAM" >/dev/null 2>&1
aws cognito-idp admin-add-user-to-group --user-pool-id "$POOL_ID" --region "$REGION" \
  --username "$PROBE_EMAIL" --group-name "team-$PROBE_TEAM"

PROBE_TOKEN=$(probe_token)
[[ -n "$PROBE_TOKEN" ]] || { echo "Could not authenticate the probe user" >&2; exit 1; }

echo
echo "Data isolation — the probe is in a different team:"
curl -s -H "X-Id-Token: $PROBE_TOKEN" "$SITE_URL/api/meetings" >"$TMP_JSON"
visible=$(count_meetings "$TMP_JSON")
check "sees none of another team's meetings" "$visible" 0
# 404 rather than 403 on purpose: 403 would confirm the id exists.
check "cannot read the meeting" "$(status_as "$PROBE_TOKEN" GET "/api/meetings/$MEETING_ID")" 404
check "cannot read its note" "$(status_as "$PROBE_TOKEN" GET "/api/meetings/$MEETING_ID/note")" 404
check "cannot read its transcript" \
  "$(status_as "$PROBE_TOKEN" GET "/api/meetings/$MEETING_ID/transcript")" 404
# Request bodies live in variables: a single-quoted literal inside $( ) does not
# survive bash's parsing of the outer substitution.
EDIT_BODY='{"title":"hijacked"}'
INVITE_BODY='{"email":"x@example.invalid","teamId":"sneaky"}'
EMPTY_BODY='{}'

check "cannot edit it" \
  "$(status_as "$PROBE_TOKEN" PATCH "/api/meetings/$MEETING_ID" "$EDIT_BODY")" 404
check "cannot delete it" "$(status_as "$PROBE_TOKEN" DELETE "/api/meetings/$MEETING_ID")" 404

echo
echo "Privilege boundary — the probe is not an admin:"
check "cannot list users" "$(status_as "$PROBE_TOKEN" GET /api/admin/users)" 403
check "cannot invite users" \
  "$(status_as "$PROBE_TOKEN" POST /api/admin/users "$INVITE_BODY")" 403
check "cannot self-promote" \
  "$(status_as "$PROBE_TOKEN" POST "/api/admin/users/$PROBE_EMAIL/admin" "$EMPTY_BODY")" 403

echo
echo "Sharing works — after joining the owning team the same data is readable:"
curl -s -H "X-Id-Token: $COGNITO_ID_TOKEN" "$SITE_URL/api/meetings/$MEETING_ID" >"$TMP_JSON"
OWNING_TEAM=$(read_field "$TMP_JSON" teamId)
if [[ -n "$OWNING_TEAM" && "$OWNING_TEAM" != personal-* ]]; then
  aws cognito-idp admin-add-user-to-group --user-pool-id "$POOL_ID" --region "$REGION" \
    --username "$PROBE_EMAIL" --group-name "team-$OWNING_TEAM"
  # A fresh token is required: group membership is a token claim.
  SHARED_TOKEN=$(probe_token)
  # Read-only. This check grants the probe real access to a real meeting, so it
  # must never exercise a destructive route: an earlier version of this script
  # left the probe token holding the owning team, and a later ad-hoc DELETE with
  # that token destroyed a live meeting record.
  check "can read the note once in the team" \
    "$(status_as "$SHARED_TOKEN" GET "/api/meetings/$MEETING_ID/note")" 200
  aws cognito-idp admin-remove-user-from-group --user-pool-id "$POOL_ID" --region "$REGION" \
    --username "$PROBE_EMAIL" --group-name "team-$OWNING_TEAM"

  # Revocation must bite immediately, not whenever a cache expires. Uses the same
  # already-minted token, which still *claims* the team: the server is expected to
  # re-read Cognito and refuse anyway. PATCH is the probe because a caller who
  # gets past the ownership check is rejected at 403 by the owner-only rule, so a
  # 403 here means the boundary leaked without anything being modified.
  check "loses access as soon as the team is removed" \
    "$(status_as "$SHARED_TOKEN" PATCH "/api/meetings/$MEETING_ID" "$EDIT_BODY")" 404
else
  echo "SKIP  sharing check (MEETING_ID is in a personal team, nothing to share)"
fi

echo
echo "Private meetings stay private — a group cannot impersonate a personal team:"
# "나만 보기" scopes a meeting to `personal-<sub>`, derived from the owner's Cognito
# sub. Subs are not secret: they appear in API responses. So a group literally named
# `team-personal-<sub>` used to satisfy the ownership check, handing whoever created
# it full read, edit, and delete of that person's private meetings. The API refuses
# to create such a group, but the console and CLI do not — hence this check goes
# through the CLI, exactly as the bypass did.
OWNER_SUB=$(read_field "$TMP_JSON" owner)
if [[ -n "$OWNER_SUB" ]]; then
  FORGED_GROUP="team-personal-$OWNER_SUB"
  aws cognito-idp create-group --user-pool-id "$POOL_ID" --region "$REGION" \
    --group-name "$FORGED_GROUP" >/dev/null 2>&1
  aws cognito-idp admin-add-user-to-group --user-pool-id "$POOL_ID" --region "$REGION" \
    --username "$PROBE_EMAIL" --group-name "$FORGED_GROUP" >/dev/null 2>&1
  FORGED_TOKEN=$(probe_token)
  # Read-only probes only: if this boundary ever leaks again, the run must not be
  # what destroys the meeting it was checking.
  check "forged personal-team group grants no read" \
    "$(status_as "$FORGED_TOKEN" GET "/api/meetings/$MEETING_ID")" 404
  check "forged personal-team group grants no note" \
    "$(status_as "$FORGED_TOKEN" GET "/api/meetings/$MEETING_ID/note")" 404
  aws cognito-idp admin-remove-user-from-group --user-pool-id "$POOL_ID" --region "$REGION" \
    --username "$PROBE_EMAIL" --group-name "$FORGED_GROUP" >/dev/null 2>&1
  aws cognito-idp delete-group --user-pool-id "$POOL_ID" --region "$REGION" \
    --group-name "$FORGED_GROUP" >/dev/null 2>&1
else
  echo "SKIP  personal-team forgery check (could not read the meeting owner)"
fi

echo
if ((fail)); then
  echo "RESULT: $pass passed, $fail FAILED"
  exit 1
fi
echo "RESULT: all $pass checks passed"
