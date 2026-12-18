#!/usr/bin/env python3
"""
Publishes the built Mac installer on the site, where 「⋯ → Mac 앱 받기」 links to it.

    SITE_URL=... desktop/macos/build.sh && .venv/bin/python desktop/macos/publish.py

Uploads dist/MONOLITH-<version>.dmg to the site bucket under downloads/ (kept by
site deploys: the deployment excludes that prefix), writes downloads/mac.json
(version, size, SHA-256) for the page, and invalidates those two paths so the
newest version is served at once. Like the rest of the site's static files, the
installer can be fetched without signing in; it holds nothing but the site address.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import pathlib
import plistlib
import sys
import time

import boto3

STACK = os.environ.get("STACK", "MeetingSttStack")
REGION = os.environ.get("AWS_REGION", "us-east-1")
HERE = pathlib.Path(__file__).resolve().parent

version = plistlib.loads((HERE / "Info.plist").read_bytes())["CFBundleShortVersionString"]
dmg = HERE / "dist" / f"MONOLITH-{version}.dmg"
if not dmg.exists():
    sys.exit(f"{dmg} is missing — run build.sh first")

outputs = {o["OutputKey"]: o["OutputValue"] for o in
           boto3.client("cloudformation", region_name=REGION).describe_stacks(StackName=STACK)["Stacks"][0]["Outputs"]}
bucket, distribution = outputs["SiteBucket"], outputs["DistributionId"]
s3 = boto3.client("s3", region_name=REGION)

body = dmg.read_bytes()
name = f"MONOLITH-{version}.dmg"
# The versioned file never changes; mac.json says which one is current.
s3.put_object(Bucket=bucket, Key=f"downloads/{name}", Body=body, ContentType="application/x-apple-diskimage",
              ContentDisposition=f'attachment; filename="{name}"', CacheControl="public, max-age=31536000, immutable")
info = {"version": version, "file": f"/downloads/{name}", "bytes": len(body),
        "sha256": hashlib.sha256(body).hexdigest(), "publishedAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")}
s3.put_object(Bucket=bucket, Key="downloads/mac.json", Body=json.dumps(info).encode(), ContentType="application/json",
              CacheControl="public, max-age=60")
boto3.client("cloudfront").create_invalidation(
    DistributionId=distribution,
    InvalidationBatch={"Paths": {"Quantity": 1, "Items": ["/downloads/mac.json"]}, "CallerReference": f"mac-{int(time.time())}"})
print(f"published {name} ({len(body) // 1024} KB) → {outputs['SiteUrl']}{info['file']}")
