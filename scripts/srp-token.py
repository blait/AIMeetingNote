#!/usr/bin/env python3
"""Prints an ID token for a username/password, using SRP.

The SPA app client only permits USER_SRP_AUTH, which boto3 does not implement —
hence pycognito. Kept as its own file so shell callers need no nested quoting.

Usage: srp-token.py <poolId> <clientId> <username> <password> [region]
"""
import sys

from pycognito import Cognito


def main() -> int:
    if len(sys.argv) < 5:
        print(__doc__, file=sys.stderr)
        return 2
    pool, client, username, password = sys.argv[1:5]
    region = sys.argv[5] if len(sys.argv) > 5 else "us-east-1"

    user = Cognito(pool, client, username=username, user_pool_region=region)
    user.authenticate(password=password)
    print(user.id_token)
    return 0


if __name__ == "__main__":
    sys.exit(main())
