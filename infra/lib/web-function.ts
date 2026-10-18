/**
 * An AWS Lambda Web Function behind CloudFront, reachable from nowhere else.
 *
 * Why a Web Function rather than the Function URL the API uses: an MCP client sends
 * every message as a POST, and a Function URL behind origin access control accepts a
 * POST only if the client itself sends `x-amz-content-sha256` — a hash of the body,
 * which a client configured with static headers cannot produce. For Web Function
 * origins CloudFront signs the body as `UNSIGNED-PAYLOAD` instead, and passes the
 * viewer's `Authorization` header through untouched (its own signature travels in a
 * separate header). So a stock MCP client works with nothing but a bearer token.
 *
 * The endpoint stays `IamAuth`, and its resource policy admits one distribution, so
 * it is exactly as locked as the Function URL: resolvable on the internet, 403 to
 * anyone who is not that distribution.
 *
 * CDK 2.268 has no L1 classes for these types yet, hence `CfnResource`. Ordering is
 * spelled out with `addDependency` because CloudFormation cannot infer it from names.
 */
import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';

export interface WebFunctionProps {
  /** Unique across every Region of the account, so callers prefix it with the stack name. */
  readonly functionName: string;
  /**
   * The deployment package: a source whose contents have `index.js` at the root.
   * Zipped as-is and uploaded to this construct's own bucket.
   */
  readonly code: s3deploy.ISource;
  readonly environment?: Record<string, string>;
  /** @default 30 seconds */
  readonly timeout?: cdk.Duration;
  /** Permissions the server needs beyond writing its logs. */
  readonly statements?: iam.PolicyStatement[];
  /**
   * Requests per second the endpoint accepts. `0` rejects everything — the switch to
   * pull when something goes wrong. Other values: 100–1000 in steps of 100.
   * @default 100
   */
  readonly rateLimit?: number;
  /** @default 2, the minimum — a ceiling on cost, not a performance setting */
  readonly maxEnvironments?: number;
}

export class WebFunction extends Construct {
  readonly functionName: string;
  readonly functionArn: string;
  readonly endpointArn: string;
  readonly endpointDomainName: string;
  readonly role: iam.Role;

  constructor(scope: Construct, id: string, props: WebFunctionProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);
    const name = props.functionName;
    this.functionName = name;
    this.functionArn = `arn:${stack.partition}:lambda:${stack.region}:${stack.account}:web-function/${name}`;

    // Its own bucket, because Lambda itself reads the package when it creates a
    // revision: the bucket must be versioned, must grant the Lambda service, and may
    // not use the AWS-managed `aws/s3` key — which is what the CDK staging bucket uses.
    const bucket = new s3.Bucket(this, 'Code', {
      versioned: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'LambdaReadsRevisionCode',
        principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
        actions: ['s3:GetObject', 's3:GetObjectVersion'],
        resources: [bucket.arnForObjects('*')],
        conditions: {
          StringEquals: { 'aws:SourceAccount': stack.account },
          ArnLike: { 'aws:SourceArn': `${this.functionArn}/revision/*` },
        },
      }),
    );

    // Unextracted, so the package lands as one zip; never pruned, because a revision
    // stays pinned to its object version and rolling back needs the old one.
    const upload = new s3deploy.BucketDeployment(this, 'Upload', {
      sources: [props.code],
      destinationBucket: bucket,
      extract: false,
      prune: false,
    });
    const key = cdk.Fn.select(0, upload.objectKeys);

    // Created here so they expire; Lambda would otherwise create them with no
    // retention, and a later attempt to manage them would collide with the name.
    // In-Region logs land in `.local` and are centralized into the plain name.
    const logGroups = [`/aws/lambda/web/${name}`, `/aws/lambda/web/${name}.local`].map(
      (logGroupName, i) =>
        new logs.LogGroup(this, `Logs${i}`, {
          logGroupName,
          retention: logs.RetentionDays.TWO_WEEKS,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
    );

    // Inline, so there is no separate policy resource for the revision to race.
    this.role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: {
        server: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: logGroups.map((g) => `${g.logGroupArn}`),
            }),
            ...(props.statements ?? []),
          ],
        }),
      },
    });

    const fn = new cdk.CfnResource(this, 'Function', {
      type: 'AWS::Lambda::WebFunction',
      properties: { FunctionName: name },
    });

    const revision = new cdk.CfnResource(this, 'Revision', {
      type: 'AWS::Lambda::WebFunctionRevision',
      properties: {
        // The bare name, not the ARN: an ARN here has been reported to break the
        // endpoint's DomainName lookup and strand the stack in ROLLBACK_FAILED.
        FunctionName: name,
        BuildConfig: {
          CodeConfig: { S3Object: { Bucket: bucket.bucketName, Key: key } },
          RuntimeConfig: { Runtime: 'nodejs24.x' },
        },
        ServiceConfig: {
          ExecutionRoleArn: this.role.roleArn,
          TimeoutSeconds: (props.timeout ?? cdk.Duration.seconds(30)).toSeconds(),
          ...(props.environment ? { EnvironmentVariables: props.environment } : {}),
        },
      },
    });
    revision.addDependency(fn);
    revision.node.addDependency(bucket.policy!, upload, this.role, ...logGroups);

    const endpoint = new cdk.CfnResource(this, 'Endpoint', {
      type: 'AWS::Lambda::WebFunctionEndpoint',
      properties: {
        FunctionName: name,
        EndpointName: 'live',
        EndpointType: 'HomeRegion',
        AuthType: 'IamAuth',
        RevisionWeights: [{ RevisionId: revision.getAtt('RevisionId'), Weight: 100 }],
        ThrottleConfig: { RateLimit: props.rateLimit ?? 100 },
        ScalingConfig: { MaxEnvironments: props.maxEnvironments ?? 2 },
      },
    });
    endpoint.addDependency(fn);

    this.endpointArn = endpoint.getAtt('EndpointArn').toString();
    this.endpointDomainName = endpoint.getAtt('DomainName').toString();
  }

  /**
   * The CloudFront origin for this endpoint.
   *
   * `always-amz-auth` is the only signing behavior Web Function origins accept, and
   * the one that leaves the viewer's `Authorization` header alone. CDK's `Signing`
   * enum predates it, so the OAC is an L1.
   */
  origin(readTimeout = cdk.Duration.seconds(60)): cloudfront.IOrigin {
    const oac = new cloudfront.CfnOriginAccessControl(this, 'OriginAccess', {
      originAccessControlConfig: {
        name: `${this.functionName}-oac`.slice(0, 64),
        originAccessControlOriginType: 'lambda',
        signingBehavior: 'always-amz-auth',
        signingProtocol: 'sigv4',
      },
    });
    return new origins.HttpOrigin(this.endpointDomainName, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      originAccessControlId: oac.attrId,
      readTimeout,
    });
  }

  /** Admits exactly one distribution; the endpoint answers 403 to everyone else. */
  allowDistribution(distribution: cloudfront.IDistribution): void {
    const stack = cdk.Stack.of(this);
    new cdk.CfnResource(this, 'InvokePolicy', {
      type: 'AWS::Lambda::ResourcePolicy',
      properties: {
        ResourceArn: this.functionArn,
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'CloudFrontOnly',
              Effect: 'Allow',
              Principal: { Service: 'cloudfront.amazonaws.com' },
              Action: 'lambda:InvokeWebFunctionEndpoint',
              Resource: this.endpointArn,
              Condition: {
                StringEquals: {
                  'aws:SourceArn': `arn:${stack.partition}:cloudfront::${stack.account}:distribution/${distribution.distributionId}`,
                },
              },
            },
          ],
        },
      },
    }).node.addDependency(this.node.findChild('Function'));
  }
}
