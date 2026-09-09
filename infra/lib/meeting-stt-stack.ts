import * as cdk from 'aws-cdk-lib';
import {
  aws_cloudfront as cloudfront,
  aws_cloudfront_origins as origins,
  aws_cognito as cognito,
  aws_dynamodb as dynamodb,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
  aws_secretsmanager as secretsmanager,
  aws_ssm as ssm,
  Duration,
  RemovalPolicy,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as path from 'node:path';

const API_DIR = path.join(__dirname, '..', '..', 'api');
const WEB_DIST = path.join(__dirname, '..', '..', 'web', 'dist');

/** Bedrock model used for note generation. Verified working in this account. */
const BEDROCK_MODEL_ID = 'global.anthropic.claude-sonnet-5';

export class MeetingSttStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ---------------------------------------------------------------- storage
    // Both buckets block public access entirely. No website endpoints, no
    // public policies: CloudFront reaches the site bucket through OAC, and the
    // data bucket is never a CloudFront origin at all.
    const siteBucket = new s3.Bucket(this, 'Site', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const dataBucket = new s3.Bucket(this, 'Data', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // Routes Object Created events to EventBridge, which starts the pipeline.
      eventBridgeEnabled: true,
      removalPolicy: RemovalPolicy.RETAIN,
      cors: [
        {
          // The presigned PUT is the only cross-origin request in the system.
          // The signature is the real authorization; CORS just permits the call.
          allowedMethods: [s3.HttpMethods.PUT],
          allowedOrigins: ['*'],
          allowedHeaders: ['*'],
          exposedHeaders: ['ETag'],
          maxAge: 3000,
        },
      ],
      lifecycleRules: [
        // Raw Transcribe output is an intermediate artifact; the readable
        // dialogue and the note are kept.
        { id: 'expire-raw-transcripts', prefix: 'raw-transcripts/', expiration: Duration.days(30) },
      ],
    });

    // ------------------------------------------------------------------- data
    const table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Meetings by owner, ordered by recording time — the month view's query.
    table.addGlobalSecondaryIndex({
      indexName: 'gsi1',
      partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
    });
    // Reverse lookup: calendar event -> its recordings.
    table.addGlobalSecondaryIndex({
      indexName: 'gsi2',
      partitionKey: { name: 'gsi2pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi2sk', type: dynamodb.AttributeType.STRING },
    });

    // Created empty; the operator writes clientId/clientSecret after deploy and
    // the app writes the refresh token. Nothing sensitive lives in the repo.
    const googleSecret = new secretsmanager.Secret(this, 'GoogleOAuth', {
      secretName: 'meeting-stt/google-oauth',
      description:
        'Google OAuth: clientId + clientSecret set manually; refreshToken written by the app',
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ------------------------------------------------------------------- auth
    const userPool = new cognito.UserPool(this, 'Pool', {
      // The single most important setting here: with self sign-up enabled,
      // anyone on the internet could register at the Hosted UI and receive a
      // valid JWT for this API.
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      standardAttributes: { email: { required: true, mutable: false } },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const userPoolDomain = userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: `meeting-stt-${this.account}` },
      // Managed login v2 additionally requires a branding style and an
      // Essentials-or-higher feature plan; without both the hosted page errors.
      managedLoginVersion: cognito.ManagedLoginVersion.CLASSIC_HOSTED_UI,
    });

    // --------------------------------------------------------------- compute
    const commonEnv = {
      TABLE_NAME: table.tableName,
      DATA_BUCKET: dataBucket.bucketName,
      GOOGLE_SECRET_ID: googleSecret.secretName,
      BEDROCK_MODEL_ID,
    };

    const fnDefaults: Partial<nodejs.NodejsFunctionProps> = {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      loggingFormat: lambda.LoggingFormat.JSON,
      bundling: {
        minify: true,
        sourceMap: true,
        // The Node 22 runtime provides SDK v3, but bundling our own pins the
        // version and removes any runtime-drift surprises.
        format: nodejs.OutputFormat.CJS,
      },
      depsLockFilePath: path.join(__dirname, '..', '..', 'package-lock.json'),
      projectRoot: path.join(__dirname, '..', '..'),
    };

    /**
     * Builds a handler with an explicit, retention-capped log group. Left to the
     * default, log groups never expire — the one line item on an otherwise
     * scale-to-zero deployment that would grow forever.
     */
    const makeFn = (
      id: string,
      handlerFile: string,
      props: Omit<nodejs.NodejsFunctionProps, 'entry' | 'logGroup'>,
    ): nodejs.NodejsFunction =>
      new nodejs.NodejsFunction(this, id, {
        ...fnDefaults,
        ...props,
        entry: path.join(API_DIR, 'src', 'handlers', `${handlerFile}.ts`),
        logGroup: new logs.LogGroup(this, `${id}Logs`, {
          retention: logs.RetentionDays.TWO_WEEKS,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
      });

    const summarizeFn = makeFn('SummarizeFn', 'summarize', {
      memorySize: 512,
      // Bedrock on a long transcript, plus the map-reduce path for outliers.
      timeout: Duration.minutes(15),
      environment: commonEnv,
    });

    const transcribeCompleteFn = makeFn('TranscribeCompleteFn', 'transcribe-complete', {
      memorySize: 1024,
      timeout: Duration.minutes(2),
      environment: { ...commonEnv, SUMMARIZE_FUNCTION_NAME: summarizeFn.functionName },
    });

    const ingestFn = makeFn('IngestFn', 'ingest', {
      memorySize: 1024,
      timeout: Duration.minutes(1),
      environment: commonEnv,
    });

    // Not in a VPC: this needs egress to googleapis.com.
    const calendarSyncFn = makeFn('CalendarSyncFn', 'calendar-sync', {
      memorySize: 512,
      timeout: Duration.minutes(5),
      environment: commonEnv,
    });

    const reaperFn = makeFn('ReaperFn', 'reaper', {
      memorySize: 512,
      timeout: Duration.minutes(5),
      environment: { ...commonEnv, SUMMARIZE_FUNCTION_NAME: summarizeFn.functionName },
    });

    // The CloudFront domain and the user pool client id are only known after
    // those resources exist, and both are downstream of this function (it is a
    // CloudFront origin, and the client's callback URLs embed the domain).
    // Passing them as environment variables would therefore create a cycle, so
    // they travel through Parameter Store under a name fixed at synth time.
    const configPrefix = `/meeting-stt/${this.stackName}`;

    const apiFn = makeFn('ApiFn', 'api-router', {
      memorySize: 512,
      // CloudFront's origin response timeout sits just above this.
      timeout: Duration.seconds(29),
      environment: {
        ...commonEnv,
        USER_POOL_ID: userPool.userPoolId,
        CALENDAR_SYNC_FUNCTION_NAME: calendarSyncFn.functionName,
        SUMMARIZE_FUNCTION_NAME: summarizeFn.functionName,
        CONFIG_PARAM_PREFIX: configPrefix,
      },
    });

    apiFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameters', 'ssm:GetParameter'],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter${configPrefix}/*`,
        ],
      }),
    );

    // AWS_IAM means a direct call to this URL is rejected; only CloudFront,
    // signing via OAC, can invoke it.
    const apiUrl = apiFn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });

    // ------------------------------------------------------------- CloudFront
    const distribution = new cloudfront.Distribution(this, 'Dist', {
      comment: 'meeting-stt: the only public entry point',
      defaultRootObject: 'index.html',
      // Includes Seoul edge locations.
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      },
      additionalBehaviors: {
        '/api/*': {
          origin: origins.FunctionUrlOrigin.withOriginAccessControl(apiUrl),
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          // Host must stay the Lambda URL host or the SigV4 signature fails to
          // verify. This policy also forwards X-Id-Token and
          // x-amz-content-sha256, both of which the API depends on.
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        },
      },
      // Deliberately no errorResponses. They apply distribution-wide, so the
      // usual SPA rewrite (403 -> /index.html with status 200) would also
      // rewrite genuine API 401/403s into an HTML page with a 200, and the
      // client would fail on JSON parsing with no useful signal.
    });

    // CDK adds a `lambda:InvokeFunctionUrl` grant for the CloudFront service
    // principal, but the documented setup also requires `lambda:InvokeFunction`.
    // Without it the origin request is signed correctly and still comes back 403.
    new lambda.CfnPermission(this, 'ApiFnCloudFrontInvoke', {
      action: 'lambda:InvokeFunction',
      functionName: apiFn.functionName,
      principal: 'cloudfront.amazonaws.com',
      sourceArn: `arn:aws:cloudfront::${this.account}:distribution/${distribution.distributionId}`,
    });

    const siteOrigin = `https://${distribution.distributionDomainName}`;

    // A public SPA client: no secret, authorization code + PKCE.
    const userPoolClient = userPool.addClient('Spa', {
      generateSecret: false,
      authFlows: { userSrp: true },
      oAuth: {
        flows: { authorizationCodeGrant: true, implicitCodeGrant: false },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.PROFILE,
        ],
        callbackUrls: [`${siteOrigin}/`, 'http://localhost:5173/'],
        logoutUrls: [`${siteOrigin}/`, 'http://localhost:5173/'],
      },
      preventUserExistenceErrors: true,
      idTokenValidity: Duration.hours(8),
      accessTokenValidity: Duration.hours(8),
      refreshTokenValidity: Duration.days(30),
    });

    // The API reads these at cold start. Only the parameter names are compiled
    // into the function, so no resource dependency is introduced.
    new ssm.StringParameter(this, 'SiteOriginParam', {
      parameterName: `${configPrefix}/site-origin`,
      stringValue: siteOrigin,
    });
    new ssm.StringParameter(this, 'UserPoolClientIdParam', {
      parameterName: `${configPrefix}/user-pool-client-id`,
      stringValue: userPoolClient.userPoolClientId,
    });

    // ------------------------------------------------------------------- IAM
    table.grantReadWriteData(apiFn);
    table.grantReadWriteData(ingestFn);
    table.grantReadWriteData(transcribeCompleteFn);
    table.grantReadWriteData(summarizeFn);
    table.grantReadWriteData(calendarSyncFn);
    table.grantReadWriteData(reaperFn);

    // The API presigns uploads, so it needs the PutObject permission it is
    // signing for; it reads back only the derived text artifacts.
    dataBucket.grantPut(apiFn, 'uploads/*');
    dataBucket.grantRead(apiFn, 'transcripts/*');
    dataBucket.grantRead(apiFn, 'notes/*');
    dataBucket.grantWrite(apiFn, 'transcripts/*');

    dataBucket.grantRead(ingestFn, 'uploads/*');
    // Because StartTranscriptionJob passes OutputBucketName *without* a
    // DataAccessRoleArn, Transcribe writes using the caller's permissions — so
    // this role must be able to write the output. Omitting it produces an
    // opaque "Unable to access the S3 URI" that reads like an input problem.
    dataBucket.grantWrite(ingestFn, 'raw-transcripts/*');

    dataBucket.grantRead(transcribeCompleteFn, 'raw-transcripts/*');
    dataBucket.grantWrite(transcribeCompleteFn, 'transcripts/*');
    dataBucket.grantRead(summarizeFn, 'transcripts/*');
    dataBucket.grantWrite(summarizeFn, 'notes/*');
    dataBucket.grantRead(reaperFn, 'raw-transcripts/*');
    dataBucket.grantWrite(reaperFn, 'transcripts/*');

    ingestFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['transcribe:StartTranscriptionJob'],
        resources: ['*'], // Transcribe jobs have no pre-creation ARN to scope to.
      }),
    );
    for (const fn of [transcribeCompleteFn, reaperFn]) {
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['transcribe:GetTranscriptionJob', 'transcribe:ListTranscriptionJobs'],
          resources: ['*'],
        }),
      );
    }

    // A `global.` inference profile can route to any region, so the
    // foundation-model resource must be region-wildcarded. Granting only the
    // profile ARN is the most common Bedrock permission failure.
    summarizeFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [
          `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/${BEDROCK_MODEL_ID}`,
          'arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-5',
          'arn:aws:bedrock:::foundation-model/anthropic.claude-sonnet-5',
        ],
      }),
    );

    googleSecret.grantRead(calendarSyncFn);
    googleSecret.grantRead(apiFn);
    // The OAuth callback stores the refresh token it receives.
    googleSecret.grantWrite(apiFn);

    summarizeFn.grantInvoke(transcribeCompleteFn);
    summarizeFn.grantInvoke(apiFn);
    summarizeFn.grantInvoke(reaperFn);
    calendarSyncFn.grantInvoke(apiFn);

    // -------------------------------------------------------------- pipeline
    new events.Rule(this, 'UploadRule', {
      description: 'New audio under uploads/ starts the pipeline',
      eventPattern: {
        source: ['aws.s3'],
        detailType: ['Object Created'],
        detail: {
          bucket: { name: [dataBucket.bucketName] },
          object: { key: [{ prefix: 'uploads/' }] },
        },
      },
      targets: [new targets.LambdaFunction(ingestFn, { retryAttempts: 2 })],
    });

    new events.Rule(this, 'TranscribeRule', {
      description: 'Transcribe job completion drives post-processing',
      eventPattern: {
        source: ['aws.transcribe'],
        detailType: ['Transcribe Job State Change'],
        detail: { TranscriptionJobStatus: ['COMPLETED', 'FAILED'] },
      },
      targets: [new targets.LambdaFunction(transcribeCompleteFn, { retryAttempts: 2 })],
    });

    new events.Rule(this, 'CalendarSchedule', {
      description: 'Incremental Google Calendar sync',
      schedule: events.Schedule.rate(Duration.minutes(15)),
      targets: [new targets.LambdaFunction(calendarSyncFn)],
    });

    // Compensates for the best-effort delivery of Transcribe state-change events.
    new events.Rule(this, 'ReaperSchedule', {
      description: 'Reconcile meetings stuck mid-pipeline',
      schedule: events.Schedule.rate(Duration.minutes(10)),
      targets: [new targets.LambdaFunction(reaperFn)],
    });

    // ------------------------------------------------------------------- web
    // Source.jsonData renders CloudFormation tokens at deploy time, so the SPA
    // can fetch /config.json at boot. That removes the usual chicken-and-egg
    // between "build the frontend" and "know the Cognito/CloudFront values".
    new s3deploy.BucketDeployment(this, 'DeploySite', {
      sources: [
        s3deploy.Source.asset(WEB_DIST),
        s3deploy.Source.jsonData('config.json', {
          region: this.region,
          userPoolId: userPool.userPoolId,
          clientId: userPoolClient.userPoolClientId,
          cognitoAuthority: `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`,
          cognitoDomain: userPoolDomain.baseUrl(),
          redirectUri: `${siteOrigin}/`,
          apiBase: '/api',
        }),
      ],
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ['/*'],
      prune: true,
    });

    // --------------------------------------------------------------- outputs
    new cdk.CfnOutput(this, 'SiteUrl', { value: siteOrigin });
    new cdk.CfnOutput(this, 'GoogleRedirectUri', {
      value: `${siteOrigin}/api/google/oauth2/callback`,
      description: 'Register this exact string in the Google Cloud console',
    });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, 'CognitoDomain', { value: userPoolDomain.baseUrl() });
    new cdk.CfnOutput(this, 'DataBucket', { value: dataBucket.bucketName });
    new cdk.CfnOutput(this, 'SiteBucket', { value: siteBucket.bucketName });
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'ApiFunctionUrl', {
      value: apiUrl.url,
      description: 'Must return 403 when called directly — CloudFront-only',
    });
    new cdk.CfnOutput(this, 'CalendarSyncFunctionName', { value: calendarSyncFn.functionName });
    new cdk.CfnOutput(this, 'ReaperFunctionName', { value: reaperFn.functionName });
  }
}
