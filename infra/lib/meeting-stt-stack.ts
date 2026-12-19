import * as cdk from 'aws-cdk-lib';
import {
  aws_cloudfront as cloudfront,
  aws_cloudfront_origins as origins,
  aws_cognito as cognito,
  aws_dynamodb as dynamodb,
  aws_ec2 as ec2,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
  aws_neptune as neptune,
  aws_opensearchserverless as aoss,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
  aws_ssm as ssm,
  Duration,
  RemovalPolicy,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { buildSync } from 'esbuild';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { WebFunction } from './web-function';

const API_DIR = path.join(__dirname, '..', '..', 'api');
const WEB_DIST = path.join(__dirname, '..', '..', 'web', 'dist');

/** Bedrock model used for note generation. Verified working in this account. */
const BEDROCK_MODEL_ID = 'global.anthropic.claude-opus-5-5';

/**
 * Verified SES sender for invitation mail. Set via `-c sesSender=...` or the
 * SES_SENDER_EMAIL environment variable; empty means use Cognito's built-in
 * sender, whose mail Gmail tends to discard.
 */
const SES_SENDER = process.env.SES_SENDER_EMAIL ?? '';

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
      // Every meeting's record and every share pointer live here; a stack change
      // that would replace or delete the table must fail instead.
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Meetings by owner, ordered by start time. This is what every calendar
    // view queries: a day, a week, or a month is one range read.
    table.addGlobalSecondaryIndex({
      indexName: 'gsi1',
      partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
    });

    // ------------------------------------------------------------------- auth
    const userPool = new cognito.UserPool(this, 'Pool', {
      // The single most important setting here: with self sign-up enabled,
      // anyone on the internet could register at the Hosted UI and receive a
      // valid JWT for this API.
      selfSignUpEnabled: false,
      // Managed login, the sign-in page in the app's own look and in Korean, needs
      // this plan. Free within its monthly-active-user free tier.
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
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
      // The code a forgotten-password reset sends (Cognito uses this template for
      // it). With no self sign-up and a fixed email, that is all it is sent for.
      userVerification: {
        emailStyle: cognito.VerificationEmailStyle.CODE,
        emailSubject: 'MONOLITH 인증 코드',
        emailBody: [
          'MONOLITH 인증 코드는 <b>{####}</b> 입니다.',
          '',
          '비밀번호 재설정을 요청하지 않으셨다면 이 메일은 무시하셔도 됩니다.',
        ].join('<br>'),
      },
      /**
       * Send through SES when a verified sender is configured.
       *
       * Cognito's built-in sender uses a shared `verificationemail.com` address
       * that Gmail routinely drops — an invitation to a Gmail account never
       * arrived — and it is capped near 50 messages a day. SES sends from an
       * address you control, so delivery is attributable and the cap is the
       * account's own.
       *
       * Falls back to the built-in sender when SES_SENDER_EMAIL is unset, so a
       * fresh deployment works before any address is verified.
       */
      email: SES_SENDER
        ? cognito.UserPoolEmail.withSES({
            fromEmail: SES_SENDER,
            fromName: '미팅 노트',
            // The verified identity lives in this stack's own region.
            sesRegion: this.region,
          })
        : cognito.UserPoolEmail.withCognito(),
      userInvitation: {
        emailSubject: '미팅 노트 계정이 생성되었습니다',
        emailBody: [
          '미팅 노트에 초대되었습니다.',
          '',
          '아이디: {username}',
          '임시 비밀번호: {####}',
          '',
          '첫 로그인 시 비밀번호를 변경하게 됩니다.',
        ].join('<br>'),
      },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const userPoolDomain = userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: `meeting-stt-${this.account}` },
      // Managed login: needs the Essentials plan (set on the pool) and a branding
      // style for the app client (LoginBranding below), or the page errors.
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });

    // --------------------------------------------------------------- compute
    const commonEnv = {
      TABLE_NAME: table.tableName,
      DATA_BUCKET: dataBucket.bucketName,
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

    // ------------------------------------------------------------------ graph
    // The knowledge graph lives in Neptune, inside a VPC with no way out: no NAT,
    // no internet gateway, no endpoints. The one function in it, GraphFn, reaches
    // only Neptune, and every other function reaches the graph by invoking GraphFn.
    // Neptune authenticates requests by IAM, so there is no password anywhere.
    const graphVpc = new ec2.Vpc(this, 'GraphVpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
    });
    const graphFnSg = new ec2.SecurityGroup(this, 'GraphFnSg', {
      vpc: graphVpc,
      allowAllOutbound: false,
      description: 'GraphFn: SPARQL to Neptune only',
    });
    const neptuneSg = new ec2.SecurityGroup(this, 'NeptuneSg', {
      vpc: graphVpc,
      allowAllOutbound: false,
      description: 'Neptune: SPARQL from GraphFn only',
    });
    neptuneSg.addIngressRule(graphFnSg, ec2.Port.tcp(8182), 'SPARQL from GraphFn');
    graphFnSg.addEgressRule(neptuneSg, ec2.Port.tcp(8182), 'SPARQL to Neptune');

    const neptuneSubnets = new neptune.CfnDBSubnetGroup(this, 'NeptuneSubnets', {
      dbSubnetGroupDescription: 'Knowledge graph, isolated subnets',
      subnetIds: graphVpc.isolatedSubnets.map((sn) => sn.subnetId),
    });
    const graphCluster = new neptune.CfnDBCluster(this, 'GraphCluster', {
      engineVersion: '1.5.0.1',
      iamAuthEnabled: true,
      storageEncrypted: true,
      deletionProtection: true,
      backupRetentionPeriod: 7,
      dbSubnetGroupName: neptuneSubnets.ref,
      vpcSecurityGroupIds: [neptuneSg.securityGroupId],
    });
    // A stack change that would remove the cluster leaves a final snapshot.
    graphCluster.applyRemovalPolicy(RemovalPolicy.SNAPSHOT);
    // The smallest instance: the graph is kilobytes per meeting, and t4g.medium
    // ($0.093/h on demand) is cheaper than Serverless, which cannot go below 1 NCU.
    new neptune.CfnDBInstance(this, 'GraphInstance', {
      dbInstanceClass: 'db.t4g.medium',
      dbClusterIdentifier: graphCluster.ref,
      autoMinorVersionUpgrade: true,
    });

    const graphFn = makeFn('GraphFn', 'graph', {
      memorySize: 512,
      timeout: Duration.seconds(60),
      vpc: graphVpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [graphFnSg],
      environment: { NEPTUNE_ENDPOINT: graphCluster.attrEndpoint, NEPTUNE_PORT: graphCluster.attrPort },
    });
    graphFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'neptune-db:connect',
          'neptune-db:ReadDataViaQuery',
          'neptune-db:WriteDataViaQuery',
          'neptune-db:DeleteDataViaQuery',
        ],
        resources: [`arn:aws:neptune-db:${this.region}:${this.account}:${graphCluster.attrClusterResourceId}/*`],
      }),
    );

    // A `global.` inference profile can route to any region, so the
    // foundation-model resource must be region-wildcarded. Granting only the
    // profile ARN is the most common Bedrock permission failure.
    const bedrockInvoke = new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
      resources: [
        `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/${BEDROCK_MODEL_ID}`,
        'arn:aws:bedrock:*::foundation-model/anthropic.claude-opus-5-5',
        'arn:aws:bedrock:::foundation-model/anthropic.claude-opus-5-5',
      ],
    });

    // Outside the VPC: it needs Bedrock, S3 and DynamoDB, and invokes GraphFn to write.
    const extractGraphFn = makeFn('ExtractGraphFn', 'extract-graph', {
      memorySize: 512,
      timeout: Duration.minutes(15),
      // Invoked asynchronously after each note. A failure is recorded on the meeting
      // (graphStatus FAILED); an automatic retry would only pay for the same answer twice.
      retryAttempts: 0,
      environment: { ...commonEnv, GRAPH_FUNCTION_NAME: graphFn.functionName },
    });
    extractGraphFn.addToRolePolicy(bedrockInvoke);
    graphFn.grantInvoke(extractGraphFn);

    // ----------------------------------------------------------------- search
    // Meeting search in OpenSearch Serverless: one document per passage of a title,
    // note or transcript, with Korean word analysis and a Titan embedding for
    // meaning search. NextGen scales to zero after ten idle minutes, so an unused
    // index costs nothing but its storage; the first search after that is slow.
    //
    // Reached over its public endpoint, but only with a SigV4 signature from one of
    // three roles named in the data access policy below: SearchIndexFn writes, the
    // API and the MCP server read. The index holds no permission data — readers
    // filter to the meetings the caller may read, decided from the live table.
    const searchName = `${this.stackName.toLowerCase()}-search`;
    const searchEncryption = new aoss.CfnSecurityPolicy(this, 'SearchEncryption', {
      name: `${searchName}-enc`,
      type: 'encryption',
      policy: JSON.stringify({ Rules: [{ ResourceType: 'collection', Resource: [`collection/${searchName}`] }], AWSOwnedKey: true }),
    });
    // The collection only: no rule for its dashboard, so the dashboard is unreachable.
    const searchNetwork = new aoss.CfnSecurityPolicy(this, 'SearchNetwork', {
      name: `${searchName}-net`,
      type: 'network',
      policy: JSON.stringify([{ Rules: [{ ResourceType: 'collection', Resource: [`collection/${searchName}`] }], AllowFromPublic: true }]),
    });
    const searchGroup = new aoss.CfnCollectionGroup(this, 'SearchGroup', {
      name: `${searchName}-group`,
      generation: 'NEXTGEN',
      // NextGen refuses DISABLED; it scales to zero regardless.
      standbyReplicas: 'ENABLED',
      // A spending cap: never more than 2 OCUs each for indexing and search.
      capacityLimits: { maxIndexingCapacityInOcu: 2, maxSearchCapacityInOcu: 2 },
    });
    const searchCollection = new aoss.CfnCollection(this, 'SearchCollection', {
      name: searchName,
      type: 'VECTORSEARCH',
      collectionGroupName: searchGroup.name,
      description: 'Meeting passages: Korean full-text and Titan embeddings',
    });
    searchCollection.addDependency(searchEncryption);
    searchCollection.addDependency(searchNetwork);
    searchCollection.addDependency(searchGroup);
    const searchEndpoint = searchCollection.attrCollectionEndpoint;
    /** IAM half of access; which indexes and operations is the data access policy's half. */
    const searchApiAccess = new iam.PolicyStatement({ actions: ['aoss:APIAccessAll'], resources: [searchCollection.attrArn] });
    const embedInvoke = new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel'],
      resources: [`arn:aws:bedrock:${this.region}::foundation-model/amazon.titan-embed-text-v2:0`],
    });

    const searchIndexFn = makeFn('SearchIndexFn', 'search-index', {
      memorySize: 512,
      timeout: Duration.minutes(5),
      // Rewriting a meeting's passages is idempotent, so the default retries are safe.
      environment: { ...commonEnv, SEARCH_ENDPOINT: searchEndpoint },
    });
    searchIndexFn.addToRolePolicy(searchApiAccess);
    searchIndexFn.addToRolePolicy(embedInvoke);

    // Finds each meeting's to-dos after its note. Outside the VPC: Bedrock, S3, DynamoDB.
    const taskExtractFn = makeFn('TaskExtractFn', 'extract-tasks', {
      memorySize: 512,
      timeout: Duration.minutes(5),
      // A failure is recorded on the meeting (tasksStatus FAILED); a retry would pay twice.
      retryAttempts: 0,
      environment: { ...commonEnv },
    });
    taskExtractFn.addToRolePolicy(bedrockInvoke);

    const summarizeFn = makeFn('SummarizeFn', 'summarize', {
      memorySize: 512,
      // Bedrock on a long transcript, plus the map-reduce path for outliers.
      timeout: Duration.minutes(15),
      environment: {
        ...commonEnv,
        EXTRACT_FUNCTION_NAME: extractGraphFn.functionName,
        SEARCH_INDEX_FUNCTION_NAME: searchIndexFn.functionName,
        TASKS_FUNCTION_NAME: taskExtractFn.functionName,
      },
    });
    extractGraphFn.grantInvoke(summarizeFn);
    searchIndexFn.grantInvoke(summarizeFn);
    taskExtractFn.grantInvoke(summarizeFn);

    /**
     * Launches the GPU worker that re-transcribes with Qwen3-ASR.
     *
     * Only starts an instance and returns — the transcription itself happens on
     * EC2, so this stays a short-lived function. Every worker setting is optional:
     * with no AMI configured it invokes summarization directly, which keeps the
     * whole second-engine feature switchable without a code change.
     */
    const refineFn = makeFn('RefineFn', 'refine', {
      memorySize: 256,
      timeout: Duration.minutes(1),
      environment: {
        ...commonEnv,
        SUMMARIZE_FUNCTION_NAME: summarizeFn.functionName,
        // Names the long-lived GPU instance to dispatch to. The instance is not
        // created by this stack: it holds a warm vLLM install and a 4.5 GB model
        // cache, which is exactly the state CloudFormation should not be recycling.
        // Setting this empty disables the second engine.
        QWEN_SERVER_TAG: process.env.QWEN_SERVER_TAG ?? 'meeting-stt-qwen-server',
        // The GPU engine: `cohere` (words; speakers from Transcribe) or `nemotron`.
        GPU_ENGINE: process.env.GPU_ENGINE ?? 'cohere',
      },
    });

    const transcribeCompleteFn = makeFn('TranscribeCompleteFn', 'transcribe-complete', {
      memorySize: 1024,
      timeout: Duration.minutes(2),
      environment: {
        ...commonEnv,
        SUMMARIZE_FUNCTION_NAME: summarizeFn.functionName,
        REFINE_FUNCTION_NAME: refineFn.functionName,
      },
    });

    const ingestFn = makeFn('IngestFn', 'ingest', {
      memorySize: 1024,
      timeout: Duration.minutes(1),
      environment: commonEnv,
    });

    const reaperFn = makeFn('ReaperFn', 'reaper', {
      memorySize: 512,
      timeout: Duration.minutes(5),
      environment: { ...commonEnv, SUMMARIZE_FUNCTION_NAME: summarizeFn.functionName },
    });

    // The user pool client id cannot be an environment variable here. This
    // function is a CloudFront origin, so CloudFront depends on it; the client's
    // callback URLs embed the CloudFront domain, so the client depends on
    // CloudFront. Passing the id in would close the loop and CloudFormation
    // rejects the cycle. Parameter Store breaks it: the name is fixed at synth
    // time, so no resource dependency is created.
    const configPrefix = `/meeting-stt/${this.stackName}`;

    const apiFn = makeFn('ApiFn', 'api-router', {
      memorySize: 512,
      // CloudFront's origin response timeout sits just above this.
      timeout: Duration.seconds(29),
      environment: {
        ...commonEnv,
        USER_POOL_ID: userPool.userPoolId,
        SUMMARIZE_FUNCTION_NAME: summarizeFn.functionName,
        CONFIG_PARAM_PREFIX: configPrefix,
        GRAPH_FUNCTION_NAME: graphFn.functionName,
        SEARCH_ENDPOINT: searchEndpoint,
        SEARCH_INDEX_FUNCTION_NAME: searchIndexFn.functionName,
      },
    });
    graphFn.grantInvoke(apiFn);
    searchIndexFn.grantInvoke(apiFn);
    apiFn.addToRolePolicy(searchApiAccess);
    apiFn.addToRolePolicy(embedInvoke);

    apiFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameters', 'ssm:GetParameter'],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter${configPrefix}/*`,
        ],
      }),
    );

    // User administration, scoped to this pool.
    //
    // AdminSetUserPassword and AdminInitiateAuth are included for self-service
    // password change only, and the handler gates them behind verifying the
    // caller's current password. Without that check these two permissions would
    // let a leaked ID token take over any account.
    apiFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'cognito-idp:AdminCreateUser',
          'cognito-idp:AdminDeleteUser',
          'cognito-idp:AdminAddUserToGroup',
          'cognito-idp:AdminRemoveUserFromGroup',
          'cognito-idp:AdminListGroupsForUser',
          // liveIdentity: refuses deleted and disabled accounts on every request.
          'cognito-idp:AdminGetUser',
          'cognito-idp:ListUsers',
          'cognito-idp:ListGroups',
          'cognito-idp:CreateGroup',
          'cognito-idp:AdminSetUserPassword',
          'cognito-idp:AdminInitiateAuth',
        ],
        resources: [userPool.userPoolArn],
      }),
    );

    // AWS_IAM means a direct call to this URL is rejected; only CloudFront,
    // signing via OAC, can invoke it.
    const apiUrl = apiFn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });

    // ------------------------------------------------------------- CloudFront
    // ------------------------------------------------------------------- MCP
    // Lets an AI agent read the meetings a user can read, using a key the user
    // issues in the UI. A Web Function rather than a second Function URL: an MCP
    // client cannot send the body hash a Function URL behind OAC demands on every
    // POST — see lib/web-function.ts.
    const mcp = new WebFunction(this, 'Mcp', {
      functionName: `${this.stackName}-mcp`,
      code: s3deploy.Source.asset(API_DIR, {
        // Hash the bundle, not the directory: the server pulls in ../lib, and a
        // change there alone must still produce a new revision.
        assetHashType: cdk.AssetHashType.OUTPUT,
        bundling: {
          image: cdk.DockerImage.fromRegistry('public.ecr.aws/docker/library/node:24-slim'),
          local: {
            tryBundle(outputDir: string) {
              buildSync({
                entryPoints: [path.join(API_DIR, 'src', 'mcp', 'server.ts')],
                outfile: path.join(outputDir, 'index.js'),
                bundle: true,
                platform: 'node',
                target: 'node24',
                format: 'cjs',
                minify: true,
                legalComments: 'none',
                logLevel: 'warning',
              });
              return true;
            },
          },
        },
      }),
      timeout: Duration.seconds(60),
      environment: {
        TABLE_NAME: table.tableName,
        DATA_BUCKET: dataBucket.bucketName,
        USER_POOL_ID: userPool.userPoolId,
        GRAPH_FUNCTION_NAME: graphFn.functionName,
        SEARCH_ENDPOINT: searchEndpoint,
      },
      statements: [
        // search_meetings: read the passages of meetings this server has decided the key may read.
        searchApiAccess,
        embedInvoke,
        // The graph tools read through GraphFn, which reads only the graphs of
        // meetings this server has already decided the key may read.
        new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [graphFn.functionArn] }),
        new iam.PolicyStatement({
          actions: ['dynamodb:GetItem', 'dynamodb:Query'],
          resources: [table.tableArn, `${table.tableArn}/index/gsi1`],
        }),
        // Only a key's `lastUsedAt`. The server never writes a meeting.
        new iam.PolicyStatement({
          actions: ['dynamodb:UpdateItem'],
          resources: [table.tableArn],
          conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['MCPKEY#*'] } },
        }),
        new iam.PolicyStatement({
          actions: ['s3:GetObject'],
          resources: [dataBucket.arnForObjects('notes/*'), dataBucket.arnForObjects('transcripts/*')],
        }),
        // liveIdentity: the key owner's account and teams, read on every request.
        new iam.PolicyStatement({
          actions: ['cognito-idp:AdminGetUser', 'cognito-idp:AdminListGroupsForUser'],
          resources: [userPool.userPoolArn],
        }),
      ],
    });
    // Web Function origins need the viewer's Authorization in the cache policy to
    // forward it at all. Max TTL 1 s only because CloudFront refuses header keys
    // when every TTL is 0; the server sends `no-store`, and POSTs are never cached.
    const mcpCachePolicy = new cloudfront.CachePolicy(this, 'McpCachePolicy', {
      comment: 'MCP: forward Authorization, cache nothing',
      headerBehavior: cloudfront.CacheHeaderBehavior.allowList('Authorization'),
      minTtl: Duration.seconds(0),
      defaultTtl: Duration.seconds(0),
      maxTtl: Duration.seconds(1),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });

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
        // After /api/*, never before: CDK numbers origins in this order, and
        // shifting /api/*'s number would replace its OAC and invoke permission.
        '/mcp': {
          origin: mcp.origin(),
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: mcpCachePolicy,
          // The endpoint routes on its own Host; the viewer's would 404.
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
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
    // Admits this distribution and nothing else to the MCP endpoint.
    mcp.allowDistribution(distribution);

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

    /**
     * The sign-in page's look: the app's dark palette and the MONOLITH logo.
     *
     * branding.json is Cognito's own complete default settings document (fetched with
     * DescribeManagedLoginBranding, ReturnMergedResources) with the colours replaced
     * by the app's; a complete document because Cognito does not merge a partial one
     * with its defaults. Dark-mode white is written fefefe, not ffffff: Cognito
     * leaves a dark-mode value out of the page's CSS when it equals the light-mode
     * one, and the page then falls back to its own near-black, so the primary
     * button's text came out black on navy. The form logo is drawn by
     * scripts/render-login-logo.mjs.
     *
     * The app no longer sends anyone here: it signs in on its own screen
     * (web/src/components/SignIn.tsx), because this page's 14px fields make an
     * iPhone zoom in and its font size is not among the settings. It stays as the
     * pool's standard sign-in page, styled, for any client that does use it.
     */
    const loginAssets = path.join(__dirname, '../assets/login');
    const asset = (category: string, colorMode: string, extension: string, file: string) => ({
      category,
      colorMode,
      extension,
      bytes: readFileSync(file).toString('base64'),
    });
    const loginBranding = new cognito.CfnManagedLoginBranding(this, 'LoginBranding', {
      userPoolId: userPool.userPoolId,
      clientId: userPoolClient.userPoolClientId,
      useCognitoProvidedValues: false,
      settings: JSON.parse(readFileSync(path.join(loginAssets, 'branding.json'), 'utf8')),
      assets: [
        asset('FORM_LOGO', 'DARK', 'PNG', path.join(loginAssets, 'form-logo-dark.png')),
        asset('FORM_LOGO', 'LIGHT', 'PNG', path.join(loginAssets, 'form-logo-light.png')),
        asset('FAVICON_SVG', 'DARK', 'SVG', path.join(__dirname, '../../web/public/monolith.svg')),
        asset('FAVICON_SVG', 'LIGHT', 'SVG', path.join(__dirname, '../../web/public/monolith.svg')),
      ],
    });
    // The style exists before the domain switches to managed login, so the page
    // never serves without one.
    userPoolDomain.node.addDependency(loginBranding);

    /**
     * A server-only client used solely to verify a user's current password before
     * changing it. Kept separate from the SPA client so ADMIN_USER_PASSWORD_AUTH
     * is never enabled on the client the browser holds, and given no OAuth flows
     * so it cannot be used to sign in through the hosted UI.
     */
    const passwordCheckClient = userPool.addClient('PasswordCheck', {
      generateSecret: false,
      authFlows: { adminUserPassword: true },
      // CDK enables the implicit grant by default, which would make this client
      // usable for signing in through the hosted UI. Cognito rejects an empty
      // OAuth block, so `disableOAuth` is the supported way to say "no hosted UI
      // at all" — this client exists only to verify a password server-side.
      disableOAuth: true,
      preventUserExistenceErrors: true,
      accessTokenValidity: Duration.minutes(5),
      idTokenValidity: Duration.minutes(5),
    });
    apiFn.addEnvironment(
      'USER_POOL_CLIENT_ID_FOR_AUTH',
      passwordCheckClient.userPoolClientId,
    );

    // The API reads these at cold start. Only the parameter names are compiled
    // into the function, so no resource dependency is introduced.
    new ssm.StringParameter(this, 'UserPoolClientIdParam', {
      parameterName: `${configPrefix}/user-pool-client-id`,
      stringValue: userPoolClient.userPoolClientId,
    });

    // ------------------------------------------------------------------- IAM
    table.grantReadWriteData(apiFn);
    table.grantReadWriteData(ingestFn);
    table.grantReadWriteData(transcribeCompleteFn);
    table.grantReadWriteData(summarizeFn);
    table.grantReadWriteData(reaperFn);
    table.grantReadWriteData(extractGraphFn);
    dataBucket.grantRead(extractGraphFn, 'transcripts/*');
    dataBucket.grantRead(extractGraphFn, 'notes/*');
    table.grantReadWriteData(searchIndexFn);
    table.grantReadWriteData(taskExtractFn);
    dataBucket.grantRead(taskExtractFn, 'transcripts/*');
    dataBucket.grantRead(taskExtractFn, 'notes/*');
    dataBucket.grantRead(searchIndexFn, 'transcripts/*');
    dataBucket.grantRead(searchIndexFn, 'notes/*');

    // Who may touch the search index, and how: SearchIndexFn writes; the API and the
    // MCP server only read. Nothing else, and no person, is named.
    const searchIndexes = [`index/${searchName}/*`];
    new aoss.CfnAccessPolicy(this, 'SearchDataAccess', {
      name: `${searchName}-data`,
      type: 'data',
      policy: cdk.Stack.of(this).toJsonString([
        {
          Description: 'SearchIndexFn writes meeting passages',
          Rules: [
            {
              ResourceType: 'index',
              Resource: searchIndexes,
              Permission: ['aoss:CreateIndex', 'aoss:DescribeIndex', 'aoss:UpdateIndex', 'aoss:ReadDocument', 'aoss:WriteDocument'],
            },
          ],
          Principal: [searchIndexFn.role!.roleArn],
        },
        {
          Description: 'The API and the MCP server read meeting passages',
          Rules: [{ ResourceType: 'index', Resource: searchIndexes, Permission: ['aoss:DescribeIndex', 'aoss:ReadDocument'] }],
          Principal: [apiFn.role!.roleArn, mcp.role.roleArn],
        },
      ]),
    });

    // The API presigns uploads, so it needs the PutObject permission it is
    // signing for; it reads back only the derived text artifacts.
    dataBucket.grantPut(apiFn, 'uploads/*');
    dataBucket.grantRead(apiFn, 'transcripts/*');
    dataBucket.grantRead(apiFn, 'notes/*');
    // Transcripts are rewritten when speakers are renamed; notes when a user
    // edits one by hand.
    dataBucket.grantWrite(apiFn, 'transcripts/*');
    dataBucket.grantWrite(apiFn, 'notes/*');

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

    summarizeFn.addToRolePolicy(bedrockInvoke);


    summarizeFn.grantInvoke(transcribeCompleteFn);
    summarizeFn.grantInvoke(apiFn);
    summarizeFn.grantInvoke(reaperFn);

    // ------------------------------------------------- second engine (optional)
    table.grantReadWriteData(refineFn);
    summarizeFn.grantInvoke(refineFn);
    refineFn.grantInvoke(transcribeCompleteFn);
    // Summarize reads the worker's output; the API serves it back as the transcript.
    dataBucket.grantRead(summarizeFn, 'qwen-transcripts/*');
    // Transcribe's diarization segments, which give each of Cohere's words its speaker.
    dataBucket.grantRead(summarizeFn, 'raw-transcripts/*');
    // The reconciled transcript is written by summarize and read by the API.
    dataBucket.grantWrite(summarizeFn, 'transcripts/*');

    /**
     * Dispatch permissions for the transcription server.
     *
     * `ssm:SendCommand` is scoped by instance tag, so this role can only run commands
     * on the GPU server and not on anything else in the account. `DescribeInstances`
     * has no resource-level scoping in EC2, but it is read-only.
     */
    refineFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ec2:DescribeInstances'],
        resources: ['*'],
      }),
    );
    refineFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:SendCommand'],
        resources: [`arn:aws:ec2:${this.region}:${this.account}:instance/*`],
        conditions: {
          StringEquals: { 'ssm:resourceTag/Name': 'meeting-stt-qwen-server' },
        },
      }),
    );
    refineFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:SendCommand'],
        // The document itself is an AWS-owned resource that SendCommand also needs.
        resources: [`arn:aws:ssm:${this.region}::document/AWS-RunShellScript`],
      }),
    );

    /**
     * The role the GPU server runs as.
     *
     * Attached to the long-lived instance by its instance profile, so the transcription
     * command inherits exactly two S3 permissions: read the audio it was told to
     * transcribe, and write its transcript and log. It needs nothing else — the
     * command arrives over SSM and the result leaves through S3.
     *
     * `ssm:UpdateInstanceInformation` and friends come from the managed policy below,
     * which is what lets the SSM agent register the instance at all.
     */
    const workerRole = new iam.Role(this, 'QwenWorkerRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Qwen transcription server: reads audio, writes transcripts',
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });
    dataBucket.grantRead(workerRole, 'uploads/*');
    dataBucket.grantWrite(workerRole, 'qwen-transcripts/*');
    new iam.CfnInstanceProfile(this, 'QwenWorkerProfile', {
      roles: [workerRole.roleName],
    });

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

    /**
     * The GPU worker's upload is the signal that its transcript is ready.
     *
     * Using the object-created event rather than having the worker call back means
     * a worker that dies after uploading still advances the pipeline, and the
     * worker needs no permission beyond writing its own prefix.
     *
     * A failed run uploads a `.failed` marker instead, so the meeting falls back to
     * Transcribe immediately rather than at the reaper's deadline.
     */
    new events.Rule(this, 'QwenTranscriptRule', {
      description: 'GPU transcript or failure marker triggers note generation',
      eventPattern: {
        source: ['aws.s3'],
        detailType: ['Object Created'],
        detail: {
          bucket: { name: [dataBucket.bucketName] },
          // Wildcards, not `prefix` plus `suffix`: an array of matchers in EventBridge
          // is OR, so listing both would fire on either. The server uploads a `.log`
          // beside the transcript, and matching the prefix alone invoked summarization
          // a second time with the log's key in place of a meeting id. Here the OR is
          // the intent — exactly one of the two files is written per run.
          object: {
            key: [
              // NVIDIA's speaker-attributed turns. The prefix predates the engine.
              { wildcard: 'qwen-transcripts/*.turns.json' },
              { wildcard: 'qwen-transcripts/*.failed' },
            ],
          },
        },
      },
      targets: [
        new targets.LambdaFunction(summarizeFn, {
          retryAttempts: 2,
          // The key is `qwen-transcripts/<meetingId>.turns.json`; summarize expects
          // `{ meetingId }`, so the id is lifted out of the key here rather than
          // teaching the handler about S3 event shapes.
          event: events.RuleTargetInput.fromObject({
            meetingId: events.EventField.fromPath('$.detail.object.key'),
            fromGpuUpload: true,
          }),
        }),
      ],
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
      // The Mac installer is published separately (desktop/macos/publish.py);
      // excluded files are neither uploaded nor pruned, so a site deploy keeps it.
      exclude: ['downloads/*'],
    });

    // --------------------------------------------------------------- outputs
    new cdk.CfnOutput(this, 'SiteUrl', { value: siteOrigin });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, 'CognitoDomain', { value: userPoolDomain.baseUrl() });
    new cdk.CfnOutput(this, 'DataBucket', { value: dataBucket.bucketName });
    new cdk.CfnOutput(this, 'SiteBucket', { value: siteBucket.bucketName });
    new cdk.CfnOutput(this, 'DistributionId', { value: distribution.distributionId });
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'ApiFunctionUrl', {
      value: apiUrl.url,
      description: 'Must return 403 when called directly — CloudFront-only',
    });
    new cdk.CfnOutput(this, 'ReaperFunctionName', { value: reaperFn.functionName });
    new cdk.CfnOutput(this, 'McpUrl', {
      value: `https://${distribution.distributionDomainName}/mcp`,
      description: 'What an agent connects to, with Authorization: Bearer <key>',
    });
    new cdk.CfnOutput(this, 'McpEndpointDomain', {
      value: mcp.endpointDomainName,
      description: 'Must return 403 when called directly — CloudFront-only',
    });
  }
}
