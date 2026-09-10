#!/usr/bin/env python3
"""Asserts the security posture of the synthesized template.

Run after `cdk synth`:  python3 scripts/verify-template.py
These are the requirements that motivated the design, so they are checked
mechanically rather than by eye.
"""
import json, sys, pathlib

TEMPLATE = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else 'cdk.out/MeetingSttStack.template.json')
# CloudFront managed policy ids.
ORP_ALL_VIEWER_EXCEPT_HOST = 'b689b0a8-53d0-40ab-baf2-68738e2966ac'
CACHE_DISABLED = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad'

resources = json.loads(TEMPLATE.read_text())['Resources']
failures = []


def check(name, ok, detail=''):
    print(('PASS  ' if ok else 'FAIL  ') + name, '' if ok else detail)
    if not ok:
        failures.append(name)


def of_type(kind):
    return {k: v for k, v in resources.items() if v['Type'] == kind}


for key, bucket in of_type('AWS::S3::Bucket').items():
    pab = bucket['Properties'].get('PublicAccessBlockConfiguration', {})
    check(f'{key}: public access fully blocked',
          all(pab.get(f) is True for f in
              ('BlockPublicAcls', 'BlockPublicPolicy', 'IgnorePublicAcls', 'RestrictPublicBuckets')),
          pab)
    check(f'{key}: no website endpoint', 'WebsiteConfiguration' not in bucket['Properties'])

for key, url in of_type('AWS::Lambda::Url').items():
    check(f'{key}: AuthType is AWS_IAM (direct calls rejected)',
          url['Properties'].get('AuthType') == 'AWS_IAM', url['Properties'].get('AuthType'))

oacs = of_type('AWS::CloudFront::OriginAccessControl')
configs = [v['Properties']['OriginAccessControlConfig'] for v in oacs.values()]
check('OAC exists for both the S3 and Lambda origins',
      {c['OriginAccessControlOriginType'] for c in configs} == {'s3', 'lambda'})
check('every OAC signs origin requests',
      all(c['SigningBehavior'] == 'always' for c in configs))

dist = next(iter(of_type('AWS::CloudFront::Distribution').values()))
config = dist['Properties']['DistributionConfig']
# Distribution-wide error responses would rewrite genuine API 401/403s into a
# 200 HTML page, breaking the client with no useful signal.
check('no CustomErrorResponses', 'CustomErrorResponses' not in config,
      config.get('CustomErrorResponses'))

api = [b for b in config.get('CacheBehaviors', []) if b['PathPattern'] == '/api/*']
check('/api/* behavior is present', len(api) == 1)
if api:
    behavior = api[0]
    # Host must stay the Lambda URL host or SigV4 verification fails; this policy
    # also forwards X-Id-Token and x-amz-content-sha256.
    check('/api/* forwards all viewer headers except Host',
          behavior.get('OriginRequestPolicyId') == ORP_ALL_VIEWER_EXCEPT_HOST,
          behavior.get('OriginRequestPolicyId'))
    check('/api/* disables caching', behavior.get('CachePolicyId') == CACHE_DISABLED)
    check('/api/* allows mutating methods',
          set(behavior.get('AllowedMethods', [])) >= {'POST', 'PUT', 'DELETE'})

for origin in config['Origins']:
    check(f"origin {origin['Id'][:30]}: OAC attached", 'OriginAccessControlId' in origin)

for pool in of_type('AWS::Cognito::UserPool').values():
    # Without this, anyone on the internet can self-register and mint a valid JWT.
    check('Cognito self sign-up is disabled',
          pool['Properties'].get('AdminCreateUserConfig', {}).get('AllowAdminCreateUserOnly') is True)

for domain in of_type('AWS::Cognito::UserPoolDomain').values():
    # Managed login v2 additionally needs a branding style and a paid feature plan.
    check('Cognito uses classic hosted UI (v1)',
          domain['Properties'].get('ManagedLoginVersion') == 1)

for key, client in of_type('AWS::Cognito::UserPoolClient').items():
    props = client['Properties']
    check(f'{key}: no client secret (PKCE)', props.get('GenerateSecret') in (False, None))

    flows = props.get('ExplicitAuthFlows') or []
    oauth = props.get('AllowedOAuthFlows')

    if 'ALLOW_ADMIN_USER_PASSWORD_AUTH' in flows:
        # The server-side password-verification client. It must not be usable for
        # signing in through the hosted UI, so it carries no OAuth flows at all.
        check(f'{key}: password-auth client has no OAuth flows', not oauth, oauth)
        check(f'{key}: password-auth client has no callback URLs',
              not props.get('CallbackURLs'), props.get('CallbackURLs'))
    else:
        # The browser-facing client: authorization code + PKCE only, never implicit.
        check(f'{key}: authorization code grant only', oauth == ['code'], oauth)
        check(f'{key}: no password auth on the browser client',
              'ALLOW_USER_PASSWORD_AUTH' not in flows and 'ALLOW_ADMIN_USER_PASSWORD_AUTH' not in flows,
              flows)

print()
if failures:
    print(f'{len(failures)} check(s) FAILED:', ', '.join(failures))
    sys.exit(1)
print('All template security checks passed.')
