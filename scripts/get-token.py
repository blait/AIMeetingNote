#!/usr/bin/env python3
"""Prints a Cognito ID token, for scripted verification against the deployed API.

The SPA client only permits SRP, which boto3 does not implement, so this uses
pycognito:

    python3 -m venv .venv && .venv/bin/pip install pycognito
    export COGNITO_ID_TOKEN=$(.venv/bin/python scripts/get-token.py)

Credentials come from COGNITO_USERNAME and COGNITO_PASSWORD. Pool and client ids
are read from the CloudFormation stack outputs unless overridden.
"""
import os
import subprocess
import sys

from pycognito import Cognito

STACK = os.environ.get("STACK", "MeetingSttStack")
REGION = os.environ.get("AWS_REGION", "us-east-1")


def stack_output(key: str) -> str:
    return subprocess.check_output(
        [
            "aws", "cloudformation", "describe-stacks",
            "--stack-name", STACK, "--region", REGION,
            "--query", f"Stacks[0].Outputs[?OutputKey=='{key}'].OutputValue",
            "--output", "text",
        ],
        text=True,
    ).strip()


def main() -> int:
    username = os.environ.get("COGNITO_USERNAME")
    password = os.environ.get("COGNITO_PASSWORD")
    if not username or not password:
        print("Set COGNITO_USERNAME and COGNITO_PASSWORD", file=sys.stderr)
        return 1

    pool_id = os.environ.get("USER_POOL_ID") or stack_output("UserPoolId")
    client_id = os.environ.get("USER_POOL_CLIENT_ID") or stack_output("UserPoolClientId")

    user = Cognito(pool_id, client_id, username=username, user_pool_region=REGION)
    user.authenticate(password=password)
    print(user.id_token)
    return 0


if __name__ == "__main__":
    sys.exit(main())
