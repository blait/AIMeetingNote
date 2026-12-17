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

dist = next(iter(of_type('AWS::CloudFront::Distribution').values()))
config = dist['Properties']['DistributionConfig']


def ref_of(value):
    """The logical id a Ref/GetAtt points at, or None."""
    if isinstance(value, dict):
        if 'Ref' in value:
            return value['Ref']
        if 'Fn::GetAtt' in value:
            return value['Fn::GetAtt'][0]
    return None


# `always-amz-auth` is the only behavior Web Function origins accept, and it is
# accepted nowhere else — so it must appear exactly on the OACs of origins whose
# domain is a Web Function endpoint, and `always` everywhere else.
web_endpoints = of_type('AWS::Lambda::WebFunctionEndpoint')
web_oacs = {ref_of(o.get('OriginAccessControlId')) for o in config['Origins']
            if ref_of(o.get('DomainName')) in web_endpoints}
for key, oac in oacs.items():
    behavior = oac['Properties']['OriginAccessControlConfig']['SigningBehavior']
    want = 'always-amz-auth' if key in web_oacs else 'always'
    check(f'{key}: signs every origin request ({want})', behavior == want, behavior)

for key, endpoint in web_endpoints.items():
    check(f'{key}: endpoint is IamAuth (direct calls rejected)',
          endpoint['Properties'].get('AuthType') == 'IamAuth', endpoint['Properties'].get('AuthType'))
    check(f'{key}: rate limit set', 'RateLimit' in endpoint['Properties'].get('ThrottleConfig', {}))

dist_id = next(iter(of_type('AWS::CloudFront::Distribution')))
for key, policy in of_type('AWS::Lambda::ResourcePolicy').items():
    statements = policy['Properties']['PolicyDocument']['Statement']
    only_cloudfront = all(st.get('Principal') == {'Service': 'cloudfront.amazonaws.com'} for st in statements)
    scoped = all(dist_id in json.dumps(st.get('Condition', {}).get('StringEquals', {}).get('aws:SourceArn', ''))
                 for st in statements)
    check(f'{key}: only CloudFront may invoke', only_cloudfront, statements)
    check(f'{key}: …and only this distribution', scoped)

for key, revision in of_type('AWS::Lambda::WebFunctionRevision').items():
    bucket = ref_of(revision['Properties']['BuildConfig']['CodeConfig']['S3Object']['Bucket'])
    policies = [p for p in of_type('AWS::S3::BucketPolicy').values() if ref_of(p['Properties']['Bucket']) == bucket]
    grants = [st for p in policies for st in p['Properties']['PolicyDocument']['Statement']
              if st.get('Principal') == {'Service': 'lambda.amazonaws.com'}]
    check(f'{key}: code bucket grants Lambda only for this function\'s revisions',
          grants and all('revision/*' in json.dumps(st.get('Condition', {})) for st in grants), grants)

for key, group in of_type('AWS::Logs::LogGroup').items():
    check(f'{key}: logs expire', 'RetentionInDays' in group['Properties'])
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

mcp = [b for b in config.get('CacheBehaviors', []) if b['PathPattern'] == '/mcp']
check('/mcp behavior is present', len(mcp) == 1)
if mcp:
    behavior = mcp[0]
    check('/mcp keeps the endpoint\'s own Host',
          behavior.get('OriginRequestPolicyId') == ORP_ALL_VIEWER_EXCEPT_HOST, behavior.get('OriginRequestPolicyId'))
    check('/mcp is HTTPS only', behavior.get('ViewerProtocolPolicy') == 'https-only')
    check('/mcp has no edge functions',
          not behavior.get('LambdaFunctionAssociations') and not behavior.get('FunctionAssociations'))
    cache = resources.get(ref_of(behavior.get('CachePolicyId')), {}).get('Properties', {}).get('CachePolicyConfig', {})
    headers = (cache.get('ParametersInCacheKeyAndForwardedToOrigin', {})
               .get('HeadersConfig', {}).get('Headers', []))
    check('/mcp forwards Authorization', 'Authorization' in headers, headers)
    check('/mcp caches at most 1 s', cache.get('MaxTTL', 999) <= 1 and cache.get('DefaultTTL', 999) == 0)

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
# ------------------------------------------------------------- knowledge graph
for key, table in of_type('AWS::DynamoDB::Table').items():
    check(f'{key}: deletion protection on', table['Properties'].get('DeletionProtectionEnabled') is True)

clusters = of_type('AWS::Neptune::DBCluster')
check('one Neptune cluster', len(clusters) == 1, list(clusters))
for key, c in clusters.items():
    props = c['Properties']
    check(f'{key}: IAM authentication on (no password)', props.get('IamAuthEnabled') is True)
    check(f'{key}: storage encrypted', props.get('StorageEncrypted') is True)
    check(f'{key}: deletion protection on', props.get('DeletionProtection') is True)
    check(f'{key}: snapshot on removal', c.get('DeletionPolicy') == 'Snapshot', c.get('DeletionPolicy'))
for key, i in of_type('AWS::Neptune::DBInstance').items():
    check(f'{key}: not publicly accessible', i['Properties'].get('PubliclyAccessible') in (None, False))

check('graph VPC has no internet gateway', not of_type('AWS::EC2::InternetGateway'))
check('graph VPC has no NAT gateway', not of_type('AWS::EC2::NatGateway'))
routes = of_type('AWS::EC2::Route')
check('graph VPC has no routes out', not routes, list(routes))

sgs = of_type('AWS::EC2::SecurityGroup')
neptune_sg = next((k for k, v in sgs.items() if v['Properties'].get('GroupDescription', '').startswith('Neptune:')), None)
graph_sg = next((k for k, v in sgs.items() if v['Properties'].get('GroupDescription', '').startswith('GraphFn:')), None)
check('Neptune and GraphFn have their own security groups', bool(neptune_sg and graph_sg), list(sgs))
for key, sg in sgs.items():
    for rule in sg['Properties'].get('SecurityGroupIngress', []):
        check(f'{key}: no ingress from an IP range', 'CidrIp' not in rule and 'CidrIpv6' not in rule, rule)
ingress = of_type('AWS::EC2::SecurityGroupIngress')
check('Neptune takes 8182 from GraphFn only',
      len(ingress) == 1 and all(ref_of(r['Properties'].get('GroupId')) == neptune_sg
                                and ref_of(r['Properties'].get('SourceSecurityGroupId')) == graph_sg
                                and r['Properties'].get('FromPort') == 8182 == r['Properties'].get('ToPort')
                                for r in ingress.values()), [r['Properties'] for r in ingress.values()])
egress = of_type('AWS::EC2::SecurityGroupEgress')
check('GraphFn may reach only Neptune on 8182',
      all(ref_of(r['Properties'].get('GroupId')) == graph_sg
          and ref_of(r['Properties'].get('DestinationSecurityGroupId')) == neptune_sg
          and r['Properties'].get('FromPort') == 8182 for r in egress.values()) and len(egress) == 1,
      [r['Properties'] for r in egress.values()])
for key, sg in sgs.items():
    if key in (neptune_sg, graph_sg):
        out = sg['Properties'].get('SecurityGroupEgress', [])
        check(f'{key}: no allow-all egress', all(r.get('CidrIp') != '0.0.0.0/0' or r.get('IpProtocol') == 'icmp' and r.get('FromPort') == 252 for r in out), out)

in_vpc = [k for k, v in of_type('AWS::Lambda::Function').items() if v['Properties'].get('VpcConfig')]
check('only GraphFn runs inside the graph VPC', len(in_vpc) == 1 and in_vpc[0].startswith('GraphFn'), in_vpc)

print()
# ------------------------------------------------------------------ search
def flatten(value):
    """A policy document as text, with each role ARN reference replaced by ROLE:<logical id>."""
    if isinstance(value, str):
        return value
    if isinstance(value, dict) and 'Fn::Join' in value:
        sep, parts = value['Fn::Join']
        return sep.join(flatten(p) for p in parts)
    if isinstance(value, dict) and 'Fn::GetAtt' in value:
        return f"ROLE:{value['Fn::GetAtt'][0]}"
    raise ValueError(f'unexpected policy fragment {value}')


def role_of(prefix):
    roles = [k for k in of_type('AWS::IAM::Role') if k.startswith(prefix)]
    return roles[0] if len(roles) == 1 else None


collections = of_type('AWS::OpenSearchServerless::Collection')
check('one search collection', len(collections) == 1, list(collections))
col_name = next(iter(collections.values()))['Properties']['Name'] if collections else None
groups = of_type('AWS::OpenSearchServerless::CollectionGroup')
for key, g in groups.items():
    limits = g['Properties'].get('CapacityLimits', {})
    check(f'{key}: NextGen (scales to zero)', g['Properties'].get('Generation') == 'NEXTGEN')
    check(f'{key}: capacity capped at 2 OCUs each way',
          0 < limits.get('MaxIndexingCapacityInOcu', 999) <= 2 and 0 < limits.get('MaxSearchCapacityInOcu', 999) <= 2, limits)

policies = of_type('AWS::OpenSearchServerless::SecurityPolicy')
enc = [json.loads(flatten(p['Properties']['Policy'])) for p in policies.values() if p['Properties']['Type'] == 'encryption']
check('search collection encrypted at rest', any(f'collection/{col_name}' in r['Resource'] for e in enc for r in e['Rules']))
net = [json.loads(flatten(p['Properties']['Policy'])) for p in policies.values() if p['Properties']['Type'] == 'network']
net_rules = [r for doc in net for stmt in doc for r in stmt['Rules']]
check('search network policy opens the collection only, never its dashboard',
      bool(net_rules) and all(r['ResourceType'] == 'collection' and r['Resource'] == [f'collection/{col_name}'] for r in net_rules),
      net_rules)

access = [json.loads(flatten(p['Properties']['Policy'])) for p in of_type('AWS::OpenSearchServerless::AccessPolicy').values()]
stmts = [st for doc in access for st in doc]
writer, api_role, mcp_role = role_of('SearchIndexFnServiceRole'), role_of('ApiFnServiceRole'), role_of('McpRole')
WRITE = {'aoss:CreateIndex', 'aoss:UpdateIndex', 'aoss:DeleteIndex', 'aoss:WriteDocument', 'aoss:*'}
principals = sorted(p for st in stmts for p in st['Principal'])
check('search data access names exactly SearchIndexFn, ApiFn and the MCP server',
      principals == sorted(f'ROLE:{r}' for r in (writer, api_role, mcp_role) if r), principals)
for st in stmts:
    perms = {perm for r in st['Rules'] for perm in r['Permission']}
    check(f"search access '{st.get('Description', '')}': index rules only, on this collection",
          all(r['ResourceType'] == 'index' and r['Resource'] == [f'index/{col_name}/*'] for r in st['Rules']), st['Rules'])
    if st['Principal'] != [f'ROLE:{writer}']:
        check(f'search readers cannot write: {st["Principal"]}', not (perms & WRITE), perms)

api_access = sorted({ref for k, v in of_type('AWS::IAM::Policy').items()
                     for stmt in v['Properties']['PolicyDocument']['Statement']
                     if 'aoss:APIAccessAll' in (stmt['Action'] if isinstance(stmt['Action'], list) else [stmt['Action']])
                     for ref in [r.get('Ref') for r in v['Properties'].get('Roles', [])]})
mcp_inline = [k for k, v in of_type('AWS::IAM::Role').items() if k == mcp_role
              and any('aoss:APIAccessAll' in json.dumps(p) for p in v['Properties'].get('Policies', []))]
check('aoss:APIAccessAll granted to those three roles only',
      sorted(api_access + mcp_inline) == sorted(r for r in (writer, api_role, mcp_role) if r), api_access + mcp_inline)

if failures:
    print(f'{len(failures)} check(s) FAILED:', ', '.join(failures))
    sys.exit(1)
print('All template security checks passed.')
