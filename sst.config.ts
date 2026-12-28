/// <reference path="./.sst/platform/config.d.ts" />

const PROJECT = "cheapkb";
const PROD_STAGE = "production";
const EXPECTED_ACCOUNT_ID = process.env.AWS_ACCOUNT_ID;

export default $config({
  app: function (input) {
    return {
      name: PROJECT,
      providers: {
        aws: {
          // Use a profile locally; CI gets short-lived keys from the OIDC role
          ...(!process.env.AWS_ACCESS_KEY_ID && {
            profile: process.env.AWS_PROFILE,
          }),
        },
      },
      removal: input?.stage === PROD_STAGE ? "retain" : "remove",
      protect: [PROD_STAGE].includes(input?.stage),
      home: "aws",
    };
  },
  run: async function () {
    const pulumi = await import("@pulumi/pulumi");
    const pulumiAws = await import("@pulumi/aws");
    const ACCOUNT_ID = (await pulumiAws.getCallerIdentity({})).accountId;
    // Optional pin: when AWS_ACCOUNT_ID is set, refuse to deploy anywhere else,
    // since resource names embed the account and a wrong caller builds a copy.
    if (EXPECTED_ACCOUNT_ID && ACCOUNT_ID !== EXPECTED_ACCOUNT_ID) {
      throw new Error(
        `Refusing to deploy as account ${ACCOUNT_ID}; expected ${EXPECTED_ACCOUNT_ID}`,
      );
    }
    const REGION = (await pulumiAws.getRegion({})).name;
    const STAGE = $app.stage;
    const stagePrefix = STAGE === PROD_STAGE ? "" : `${STAGE}-`;
    const name = (service: string) =>
      `${PROJECT}-${stagePrefix}${service}-${ACCOUNT_ID}-${REGION}`;
    const vectorBucketName = name("vecs");
    const storageBucketName = name("storage");
    const storageOrigin = `https://${storageBucketName}.s3.${REGION}.amazonaws.com`;
    const vectorIndexName = STAGE === PROD_STAGE ? "default" : STAGE;
    // Named here because the upload paths that call this adapter are created before it.
    const ingestAdapterName = name("ingest-adapter");
    const ingestAdapterArn = `arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${ingestAdapterName}`;
    const vectorIndexArn = `arn:aws:s3vectors:${REGION}:${ACCOUNT_ID}:bucket/${vectorBucketName}/index/${vectorIndexName}`;
    const embeddingModelId =
      process.env.BEDROCK_EMBEDDING_MODEL ?? "us.cohere.embed-v4:0";
    const embeddingBaseModelId = embeddingModelId.replace(
      /^(?:apac|eu|global|us)\./,
      "",
    );
    const embeddingModelResources = /^(?:apac|eu|global|us)\./.test(
      embeddingModelId,
    )
      ? [
          `arn:aws:bedrock:${REGION}:${ACCOUNT_ID}:inference-profile/${embeddingModelId}`,
          `arn:aws:bedrock:*::foundation-model/${embeddingBaseModelId}`,
        ]
      : [`arn:aws:bedrock:${REGION}::foundation-model/${embeddingBaseModelId}`];
    const spareModelId = spareModel(embeddingBaseModelId);
    embeddingModelResources.push(
      ...[spareModelId].filter(Boolean).flatMap((id) => [
        `arn:aws:bedrock:${REGION}:${ACCOUNT_ID}:inference-profile/${id}`,
        `arn:aws:bedrock:*::foundation-model/${embeddingBaseModelId}`,
        // The global profile is checked against an ARN with no region at all.
        `arn:aws:bedrock:::foundation-model/${embeddingBaseModelId}`,
      ]),
    );
    const embeddingInvocationPermission = {
      actions: ["bedrock:InvokeModel"],
      resources: embeddingModelResources,
    };
    const domain = stageDomain(STAGE);

    const api = new sst.aws.ApiGatewayV2("Api", {
      domain: domain ? { name: `api.${domain}`, path: "v1" } : undefined,
      cors: {
        allowOrigins: ["*"],
        allowHeaders: [
          "Content-Type",
          "Authorization",
          "Mcp-Method",
          "Mcp-Name",
          "Mcp-Protocol-Version",
        ],
        allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
        // Browsers cap this (Chromium at 2 hours), so repeat calls skip the preflight.
        maxAge: "1 day",
      },
      transform: {
        api: (a) => {
          a.name = name("api");
        },
        stage: (s) => {
          s.name = "v1";
          // Caps unauthenticated floods before they reach a Lambda.
          s.defaultRouteSettings = {
            throttlingBurstLimit: 100,
            throttlingRateLimit: 50,
          };
        },
      },
    });
    const apiOrigin = api.url.apply((url) => new URL(url).origin);
    const apiUrl = pulumi.interpolate`${apiOrigin}/v1`;

    // Browsers ignore frame-ancestors in a <meta> CSP, so framing and
    // transport rules are sent as headers from CloudFront.
    const webHeaders = new pulumiAws.cloudfront.ResponseHeadersPolicy(
      "WebHeaders",
      {
        name: name("web-headers"),
        securityHeadersConfig: {
          contentSecurityPolicy: {
            contentSecurityPolicy: "frame-ancestors 'none'",
            override: true,
          },
          contentTypeOptions: { override: true },
          frameOptions: { frameOption: "DENY", override: true },
          referrerPolicy: { referrerPolicy: "no-referrer", override: true },
          strictTransportSecurity: {
            accessControlMaxAgeSec: 63072000,
            includeSubdomains: true,
            override: true,
          },
        },
      },
    );

    // Deploy the frontend to an S3 bucket served by a CloudFront distribution
    const web = new sst.aws.StaticSite("Web", {
      path: "web",
      domain: domain,
      build: {
        command:
          "bun install --frozen-lockfile --ignore-scripts && bun run build",
        output: "dist",
      },
      environment: {
        VITE_API_URL: apiUrl,
        VITE_API_ORIGIN: apiOrigin,
        VITE_STORAGE_ORIGIN: storageOrigin,
        VITE_POSTHOG_KEY: process.env.POSTHOG_KEY ?? "",
        VITE_POSTHOG_HOST:
          process.env.POSTHOG_HOST || "https://eu.i.posthog.com",
      },
      transform: {
        cdn: (c) => {
          c.transform = {
            distribution: (d) => {
              d.defaultCacheBehavior = pulumi
                .output(d.defaultCacheBehavior)
                .apply((behavior) => ({
                  ...behavior,
                  responseHeadersPolicyId: webHeaders.id,
                }));
            },
          };
        },
      },
    });

    const storage = new sst.aws.Bucket("Storage", {
      versioning: true,
      transform: {
        bucket: (a) => {
          a.bucket = storageBucketName;
        },
      },
    });

    new pulumiAws.s3.BucketCorsConfigurationV2("StorageCors", {
      bucket: storage.name,
      corsRules: [
        {
          allowedHeaders: ["*"],
          // GET lets the web app read a previewed file through its signed link.
          allowedMethods: ["GET", "POST"],
          allowedOrigins: [web.url],
          exposeHeaders: ["ETag"],
          maxAgeSeconds: 3600,
        },
      ],
    });

    new pulumiAws.s3.BucketLifecycleConfigurationV2("StorageLifecycle", {
      bucket: storage.name,
      rules: [
        {
          id: "expire-noncurrent-versions",
          status: "Enabled",
          filter: { prefix: "" },
          noncurrentVersionExpiration: { noncurrentDays: 7 },
          abortIncompleteMultipartUpload: { daysAfterInitiation: 1 },
        },
      ],
    });

    const table = new sst.aws.Dynamo("Meta", {
      fields: {
        pk: "string",
        sk: "string",
        gsi2pk: "string",
        gsi2sk: "string",
      },
      primaryIndex: { hashKey: "pk", rangeKey: "sk" },
      globalIndexes: {
        GSI2: { hashKey: "gsi2pk", rangeKey: "gsi2sk" },
      },
      ttl: "ttl",
      transform: {
        table: (a) => {
          a.name = name("meta");
          a.deletionProtectionEnabled = STAGE === PROD_STAGE;
        },
      },
    });

    const plansTable = new sst.aws.Dynamo("Plans", {
      fields: {
        pk: "string",
        sk: "string",
      },
      primaryIndex: { hashKey: "pk", rangeKey: "sk" },
      transform: {
        table: (a) => {
          a.name = name("plans");
          a.deletionProtectionEnabled = STAGE === PROD_STAGE;
        },
      },
    });

    const accountsTable = new sst.aws.Dynamo("Accounts", {
      fields: {
        pk: "string",
        sk: "string",
      },
      primaryIndex: { hashKey: "pk", rangeKey: "sk" },
      ttl: "ttl",
      transform: {
        table: (a) => {
          a.name = name("accounts");
          a.deletionProtectionEnabled = STAGE === PROD_STAGE;
        },
      },
    });

    const tagsTable = new sst.aws.Dynamo("Tags", {
      fields: {
        pk: "string",
        sk: "string",
      },
      primaryIndex: { hashKey: "pk", rangeKey: "sk" },
      transform: {
        table: (a) => {
          a.name = name("tags");
          a.deletionProtectionEnabled = STAGE === PROD_STAGE;
        },
      },
    });

    const rateLimitsTable = new sst.aws.Dynamo("RateLimits", {
      fields: {
        pk: "string",
        sk: "string",
      },
      primaryIndex: { hashKey: "pk", rangeKey: "sk" },
      transform: {
        table: (a) => {
          a.name = name("rate-limits");
          a.deletionProtectionEnabled = STAGE === PROD_STAGE;
        },
      },
    });

    const DEFAULT_PLAN = {
      planId: "basic",
      label: "Basic",
      priceMonthlyCents: 0,
      monthlyAllowanceCents: 100,
    };
    const DEFAULT_PLAN_ID = DEFAULT_PLAN.planId;

    new pulumiAws.dynamodb.TableItem(`Plan-${DEFAULT_PLAN.planId}`, {
      tableName: plansTable.name,
      hashKey: "pk",
      rangeKey: "sk",
      item: JSON.stringify({
        pk: { S: `PLAN#${DEFAULT_PLAN.planId}` },
        sk: { S: "PLAN" },
        planId: { S: DEFAULT_PLAN.planId },
        label: { S: DEFAULT_PLAN.label },
        priceMonthlyCents: { N: String(DEFAULT_PLAN.priceMonthlyCents) },
        monthlyAllowanceCents: {
          N: String(DEFAULT_PLAN.monthlyAllowanceCents),
        },
      }),
    });

    const pipelineDlq = new sst.aws.Queue("PipelineDLQ", {
      transform: {
        queue: (a) => {
          a.name = name("pipeline-dlq");
        },
      },
    });
    // Holds S3 events the adapters could not process after S3's own retries.
    const adapterDlq = new sst.aws.Queue("AdapterDLQ", {
      transform: {
        queue: (a) => {
          a.name = name("adapter-dlq");
          a.messageRetentionSeconds = 14 * 24 * 60 * 60;
        },
      },
    });
    // Parse, chunk and embed share one queue because each Lambda event source
    // idle-polls ~260k SQS requests/month against the 1M free tier.
    const pipelineQueue = new sst.aws.Queue("Pipeline", {
      visibilityTimeout: "900 seconds",
      dlq: { queue: pipelineDlq.arn, retry: 3 },
      transform: {
        queue: (a) => {
          a.name = name("pipeline-queue");
          a.receiveWaitTimeSeconds = 20;
        },
      },
    });

    // Every Lambda runs the one binary, and CHEAPKB_FUNCTION picks its handler. The "-rust" names
    // keep the TypeScript functions serving until the Rust ones have taken over, and back.
    const rustFunction = {
      architecture: "arm64",
      handler: "./functions.cheapkb",
      runtime: "rust",
    } as const;

    const baseEnv = {
      TABLE_NAME: table.name,
      PLANS_TABLE_NAME: plansTable.name,
      ACCOUNTS_TABLE_NAME: accountsTable.name,
      TAGS_TABLE_NAME: tagsTable.name,
      RATE_LIMITS_TABLE_NAME: rateLimitsTable.name,
      DEFAULT_PLAN_ID: DEFAULT_PLAN_ID,
      STORAGE_BUCKET_NAME: storage.name,
      PIPELINE_QUEUE_URL: pipelineQueue.url,
      VECTOR_BUCKET_NAME: vectorBucketName,
      VECTOR_INDEX_NAME: vectorIndexName,
      CHUNK_MAX_TOKENS: process.env.CHUNK_MAX_TOKENS!,
      CHUNK_OVERLAP_TOKENS: process.env.CHUNK_OVERLAP_TOKENS!,
      MAX_UPLOAD_BYTES: process.env.MAX_UPLOAD_BYTES ?? "52428800",
      MAX_IMAGE_UPLOAD_BYTES: process.env.MAX_IMAGE_UPLOAD_BYTES ?? "5242880",
      MAX_CHUNKS_PER_DOCUMENT: process.env.MAX_CHUNKS_PER_DOCUMENT ?? "1000",
      MAX_STORAGE_BYTES: process.env.MAX_STORAGE_BYTES ?? "1073741824",
      EMBEDDING_INPUT_PRICE_PER_1M_TOKENS:
        process.env.EMBEDDING_INPUT_PRICE_PER_1M_TOKENS ?? "0.12",
      DEPLOYMENT_STAGE: STAGE,
      POSTHOG_KEY: process.env.POSTHOG_KEY ?? "",
      POSTHOG_HOST: process.env.POSTHOG_HOST || "https://eu.i.posthog.com",
      APP_ORIGIN: $dev ? "http://localhost:5173" : web.url,
    };

    const embedEnv = {
      ...baseEnv,
      BEDROCK_EMBEDDING_MODEL: embeddingModelId,
      BEDROCK_SPARE_MODEL: spareModelId,
      EMBEDDING_DIMENSION: "1024",
    };

    if (STAGE === PROD_STAGE) {
      const invocationLogPrefix = "model-invocations";
      const invocationLogs = new sst.aws.Bucket("BedrockInvocationLogs", {
        policy: [
          {
            actions: ["s3:PutObject"],
            principals: [
              { type: "service", identifiers: ["bedrock.amazonaws.com"] },
            ],
            paths: [
              `${invocationLogPrefix}/AWSLogs/${ACCOUNT_ID}/BedrockModelInvocationLogs/*`,
            ],
            conditions: [
              {
                test: "StringEquals",
                variable: "aws:SourceAccount",
                values: [ACCOUNT_ID],
              },
              {
                test: "ArnLike",
                variable: "aws:SourceArn",
                values: [`arn:aws:bedrock:${REGION}:${ACCOUNT_ID}:*`],
              },
            ],
          },
        ],
        transform: {
          bucket: (a) => {
            a.bucket = name("bedrock-logs");
          },
        },
      });

      new pulumiAws.s3.BucketLifecycleConfigurationV2(
        "BedrockInvocationLogsLifecycle",
        {
          bucket: invocationLogs.name,
          rules: [
            {
              id: "expire-model-invocation-logs",
              status: "Enabled",
              filter: { prefix: "" },
              expiration: { days: 7 },
              abortIncompleteMultipartUpload: { daysAfterInitiation: 1 },
            },
          ],
        },
      );

      new pulumiAws.bedrockmodel.InvocationLoggingConfiguration(
        "BedrockInvocationLogging",
        {
          loggingConfig: {
            // Metadata and token counts only; document text and images stay out of logs.
            embeddingDataDeliveryEnabled: false,
            imageDataDeliveryEnabled: false,
            s3Config: {
              bucketName: invocationLogs.name,
              keyPrefix: invocationLogPrefix,
            },
            textDataDeliveryEnabled: false,
            videoDataDeliveryEnabled: false,
          },
        },
      );
    }

    new pulumiAws.cloudformation.Stack("Vectors", {
      name: name("vectors"),
      templateBody: JSON.stringify({
        AWSTemplateFormatVersion: "2010-09-09",
        Resources: {
          VectorBucket: {
            Type: "AWS::S3Vectors::VectorBucket",
            Properties: { VectorBucketName: vectorBucketName },
          },
          VectorIndex: {
            Type: "AWS::S3Vectors::Index",
            DependsOn: "VectorBucket",
            Properties: {
              VectorBucketName: vectorBucketName,
              IndexName: vectorIndexName,
              DataType: "float32",
              Dimension: 1024,
              DistanceMetric: "cosine",
              MetadataConfiguration: {
                NonFilterableMetadataKeys: [
                  "text",
                  "chunkPreview",
                  "s3ChunkKey",
                ],
              },
            },
          },
        },
      }),
    });

    const uploadFn = new sst.aws.Function("UploadRust", {
      ...rustFunction,
      timeout: "10 seconds",
      memory: "128 MB",
      description: "Generate presigned upload URL and create document record",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "upload" },
      permissions: [
        {
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:Query",
            "dynamodb:TransactWriteItems",
            "dynamodb:UpdateItem",
          ],
          resources: [table.arn, accountsTable.arn, rateLimitsTable.arn],
        },
        // At the processing cap, the recent uploads are read in one batch.
        { actions: ["dynamodb:BatchGetItem"], resources: [table.arn] },
        {
          actions: ["dynamodb:Query"],
          resources: [pulumi.interpolate`${table.arn}/index/GSI2`],
        },
        {
          actions: ["dynamodb:GetItem"],
          resources: [plansTable.arn],
        },
        {
          actions: ["s3:PutObject"],
          resources: [pulumi.interpolate`${storage.arn}/raw/*`],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("upload-rust");
        },
      },
    });

    const ingestFn = new sst.aws.Function("IngestFnRust", {
      ...rustFunction,
      timeout: "10 seconds",
      memory: "128 MB",
      description:
        "Report a document's ingest status and start its first upload early",
      environment: {
        ...baseEnv,
        CHEAPKB_FUNCTION: "ingest",
        INGEST_ADAPTER_NAME: ingestAdapterName,
      },
      permissions: [
        { actions: ["dynamodb:GetItem"], resources: [table.arn] },
        // HeadObject reads the landed file's size and version.
        {
          actions: ["s3:GetObject"],
          resources: [pulumi.interpolate`${storage.arn}/raw/*`],
        },
        {
          actions: ["lambda:InvokeFunction"],
          resources: [ingestAdapterArn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("ingest-rust");
        },
      },
    });

    pipelineQueue.subscribe(
      {
        ...rustFunction,
        timeout: "300 seconds",
        // Measured peaks: 152 MB embedding ten 5 MB images, 117 MB parsing a 50 MB file, so
        // 256 MB keeps about 1.7x headroom.
        memory: "256 MB",
        description:
          "Route pipeline messages to the parse, chunk, embed, move and delete stages",
        environment: {
          CHEAPKB_FUNCTION: "pipeline",
          ...embedEnv,
          VECTOR_BATCH: process.env.VECTOR_BATCH!,
          EMBED_BATCH: process.env.EMBED_BATCH!,
        },
        permissions: [
          {
            actions: ["s3:GetObject"],
            resources: [
              pulumi.interpolate`${storage.arn}/raw/*`,
              pulumi.interpolate`${storage.arn}/parsed/*`,
            ],
          },
          {
            actions: ["s3:PutObject"],
            resources: [pulumi.interpolate`${storage.arn}/parsed/*`],
          },
          // The chunk stage reads the version its parse wrote.
          {
            actions: ["s3:GetObjectVersion"],
            resources: [pulumi.interpolate`${storage.arn}/parsed/*`],
          },
          // The parse stage removes the text of a document deleted or replaced while it was parsed.
          { actions: ["s3:ListBucketVersions"], resources: [storage.arn] },
          {
            actions: ["s3:DeleteObject", "s3:DeleteObjectVersion"],
            resources: [pulumi.interpolate`${storage.arn}/parsed/*`],
          },
          // The delete stage finishes a delete of chosen documents that was cut short.
          {
            actions: ["s3:DeleteObject"],
            resources: [pulumi.interpolate`${storage.arn}/raw/*`],
          },
          // The move stage lists chunks and swaps the file-name row as PATCH /documents/{id} does.
          {
            actions: [
              "dynamodb:BatchWriteItem",
              "dynamodb:DeleteItem",
              "dynamodb:GetItem",
              "dynamodb:PutItem",
              "dynamodb:Query",
              "dynamodb:TransactWriteItems",
              "dynamodb:UpdateItem",
            ],
            resources: [table.arn, accountsTable.arn],
          },
          {
            actions: [
              "s3vectors:DeleteVectors",
              "s3vectors:GetVectors",
              "s3vectors:PutVectors",
            ],
            resources: [vectorIndexArn],
          },
          embeddingInvocationPermission,
          {
            actions: ["sqs:SendMessage"],
            resources: [pipelineQueue.arn],
          },
        ],
        transform: {
          function: (a, options) => {
            a.name = name("pipeline-rust");
            options.deleteBeforeReplace = false;
          },
        },
      },
      {
        // No batch window: with even one second, AWS can hold a message for 20 on a quiet queue.
        batch: {
          size: 10,
          partialResponses: true,
        },
        transform: {
          // One tenant flooding the queue must not use up everyone's Bedrock quota.
          eventSourceMapping: (a) => {
            a.scalingConfig = { maximumConcurrency: 5 };
          },
        },
      },
    );
    const queryFn = new sst.aws.Function("QueryRust", {
      ...rustFunction,
      timeout: "30 seconds",
      memory: "128 MB",
      description: "Vector similarity search with metadata filters",
      environment: { ...embedEnv, CHEAPKB_FUNCTION: "query" },
      permissions: [
        // Only legacy vectors point at a chunk object; new ones carry their text.
        {
          actions: ["s3:GetObject"],
          resources: [pulumi.interpolate`${storage.arn}/chunks/*`],
        },
        {
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:Query",
            "dynamodb:UpdateItem",
          ],
          resources: [accountsTable.arn, rateLimitsTable.arn],
        },
        {
          actions: ["dynamodb:GetItem"],
          resources: [plansTable.arn],
        },
        {
          actions: ["s3vectors:QueryVectors", "s3vectors:GetVectors"],
          resources: [vectorIndexArn],
        },
        embeddingInvocationPermission,
      ],
      transform: {
        function: (a) => {
          a.name = name("query-rust");
        },
      },
    });

    const adminListFn = new sst.aws.Function("AdminListRust", {
      ...rustFunction,
      timeout: "10 seconds",
      memory: "128 MB",
      description: "List all documents with status and metadata",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "admin-list" },
      permissions: [
        {
          actions: ["dynamodb:Query"],
          resources: [table.arn, pulumi.interpolate`${table.arn}/index/*`],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("admin-list-rust");
        },
      },
    });

    const adminGetFn = new sst.aws.Function("AdminGetRust", {
      ...rustFunction,
      timeout: "10 seconds",
      memory: "128 MB",
      description:
        "Get a single document with its chunk details and a file preview link",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "admin-get" },
      permissions: [
        {
          actions: ["dynamodb:GetItem", "dynamodb:Query"],
          resources: [table.arn],
        },
        // Signs the short-lived preview links and reads stored text; the handler checks ownership first.
        {
          actions: ["s3:GetObject"],
          resources: [
            pulumi.interpolate`${storage.arn}/raw/*`,
            pulumi.interpolate`${storage.arn}/parsed/*/v1/document.md`,
            pulumi.interpolate`${storage.arn}/parsed/*/v1/pages.json`,
          ],
        },
        // GetObject on a missing key returns 404 only with ListBucket; 403 otherwise.
        { actions: ["s3:ListBucket"], resources: [storage.arn] },
      ],
      transform: {
        function: (a) => {
          a.name = name("admin-get-rust");
        },
      },
    });

    const adminReindexFn = new sst.aws.Function("AdminReindexRust", {
      ...rustFunction,
      timeout: "30 seconds",
      memory: "128 MB",
      description: "Restart a failed document from its failed pipeline step",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "admin-reindex" },
      permissions: [
        {
          actions: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
          resources: [table.arn],
        },
        {
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:Query",
            "dynamodb:UpdateItem",
          ],
          resources: [accountsTable.arn, rateLimitsTable.arn],
        },
        { actions: ["dynamodb:GetItem"], resources: [plansTable.arn] },
        {
          actions: ["sqs:SendMessage"],
          resources: [pipelineQueue.arn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("admin-reindex-rust");
        },
      },
    });

    const adminDeleteFn = new sst.aws.Function("AdminDeleteRust", {
      ...rustFunction,
      timeout: "30 seconds",
      memory: "128 MB",
      description:
        "Delete a document and all derived data (vectors, parsed, legacy chunk objects, source)",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "admin-delete" },
      permissions: [
        {
          actions: [
            "s3:ListBucketVersions",
            "s3:GetObject",
            "s3:DeleteObject",
            "s3:DeleteObjectVersion",
          ],
          resources: [storage.arn, pulumi.interpolate`${storage.arn}/*`],
        },
        // HeadObject on a missing key returns 404 only with ListBucket; 403 otherwise.
        { actions: ["s3:ListBucket"], resources: [storage.arn] },
        {
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:Query",
            "dynamodb:TransactWriteItems",
            "dynamodb:UpdateItem",
            "dynamodb:DeleteItem",
            "dynamodb:BatchWriteItem",
          ],
          resources: [table.arn, accountsTable.arn],
        },
        {
          actions: ["s3vectors:DeleteVectors"],
          resources: [vectorIndexArn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("admin-delete-rust");
        },
      },
    });

    const adminUpdateFn = new sst.aws.Function("AdminUpdateRust", {
      ...rustFunction,
      timeout: "60 seconds",
      // An edit re-reads and re-writes every vector, which is mostly CPU work, and CPU grows with
      // memory: a long document takes a quarter of the time for the same price.
      memory: "512 MB",
      description:
        "Update document title, tags and folder in metadata and vectors",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "admin-update" },
      permissions: [
        {
          actions: [
            "dynamodb:DeleteItem",
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:Query",
            "dynamodb:TransactWriteItems",
            "dynamodb:UpdateItem",
          ],
          resources: [table.arn],
        },
        {
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:UpdateItem",
          ],
          resources: [rateLimitsTable.arn],
        },
        {
          actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Query"],
          resources: [accountsTable.arn],
        },
        { actions: ["dynamodb:GetItem"], resources: [plansTable.arn] },
        {
          actions: [
            "s3vectors:DeleteVectors",
            "s3vectors:GetVectors",
            "s3vectors:PutVectors",
          ],
          resources: [vectorIndexArn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("admin-update-rust");
        },
      },
    });

    const tagsListFn = new sst.aws.Function("TagsListRust", {
      ...rustFunction,
      timeout: "10 seconds",
      memory: "128 MB",
      description: "List per-user tags",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "tags-list" },
      permissions: [
        {
          actions: ["dynamodb:Query"],
          resources: [tagsTable.arn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("tags-list-rust");
        },
      },
    });

    const tagsCreateFn = new sst.aws.Function("TagsCreateRust", {
      ...rustFunction,
      timeout: "10 seconds",
      memory: "128 MB",
      description: "Create a per-user tag",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "tags-create" },
      permissions: [
        {
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:Query",
            "dynamodb:TransactWriteItems",
            "dynamodb:UpdateItem",
          ],
          resources: [tagsTable.arn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("tags-create-rust");
        },
      },
    });

    const tagsUpdateFn = new sst.aws.Function("TagsUpdateRust", {
      ...rustFunction,
      timeout: "10 seconds",
      memory: "128 MB",
      description: "Update a per-user tag color",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "tags-update" },
      permissions: [
        {
          actions: ["dynamodb:UpdateItem"],
          resources: [tagsTable.arn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("tags-update-rust");
        },
      },
    });

    const tagsDeleteFn = new sst.aws.Function("TagsDeleteRust", {
      ...rustFunction,
      timeout: "10 seconds",
      memory: "128 MB",
      description: "Delete a per-user tag",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "tags-delete" },
      permissions: [
        {
          actions: ["dynamodb:DeleteItem"],
          resources: [tagsTable.arn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("tags-delete-rust");
        },
      },
    });

    const billingFn = new sst.aws.Function("BillingRust", {
      ...rustFunction,
      timeout: "10 seconds",
      memory: "128 MB",
      description: "Return current account usage and billing summary",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "billing" },
      permissions: [
        {
          actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Query"],
          resources: [accountsTable.arn],
        },
        {
          actions: ["dynamodb:GetItem"],
          resources: [plansTable.arn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("billing-rust");
        },
      },
    });

    const billingAccountFn = new sst.aws.Function("BillingAccountRust", {
      ...rustFunction,
      timeout: "10 seconds",
      memory: "128 MB",
      description: "Return current account profile and plan",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "billing-account" },
      permissions: [
        {
          actions: ["dynamodb:GetItem"],
          resources: [accountsTable.arn],
        },
        {
          actions: ["dynamodb:GetItem"],
          resources: [plansTable.arn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("billing-account-rust");
        },
      },
    });

    const accountResetFn = new sst.aws.Function("AccountResetRust", {
      ...rustFunction,
      timeout: "30 seconds",
      memory: "128 MB",
      description: "Delete every document, folder and tag the caller owns",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "account-reset" },
      permissions: [
        {
          actions: ["dynamodb:Query"],
          resources: [pulumi.interpolate`${table.arn}/index/GSI2`],
        },
        {
          actions: [
            "dynamodb:BatchGetItem",
            "dynamodb:BatchWriteItem",
            "dynamodb:Query",
            "dynamodb:UpdateItem",
          ],
          resources: [table.arn],
        },
        {
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:TransactWriteItems",
            "dynamodb:UpdateItem",
          ],
          resources: [accountsTable.arn, rateLimitsTable.arn],
        },
        {
          actions: ["dynamodb:BatchWriteItem", "dynamodb:Query"],
          resources: [tagsTable.arn],
        },
        {
          actions: ["s3:DeleteObject"],
          resources: [pulumi.interpolate`${storage.arn}/raw/*`],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("account-reset-rust");
        },
      },
    });

    const adminFoldersFn = new sst.aws.Function("AdminFoldersRust", {
      ...rustFunction,
      timeout: "30 seconds",
      memory: "128 MB",
      description: "Create, move, rename or delete a folder of documents",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "admin-folders" },
      permissions: [
        {
          actions: [
            "dynamodb:BatchGetItem",
            "dynamodb:BatchWriteItem",
            "dynamodb:DeleteItem",
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:Query",
            "dynamodb:UpdateItem",
          ],
          resources: [table.arn, pulumi.interpolate`${table.arn}/index/*`],
        },
        {
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:UpdateItem",
          ],
          resources: [rateLimitsTable.arn],
        },
        {
          // HeadObject reads an older document's size before its file is deleted.
          actions: ["s3:DeleteObject", "s3:GetObject"],
          resources: [pulumi.interpolate`${storage.arn}/raw/*`],
        },
        // Without it, HeadObject on a missing file answers 403 instead of NotFound.
        { actions: ["s3:ListBucket"], resources: [storage.arn] },
        { actions: ["sqs:SendMessage"], resources: [pipelineQueue.arn] },
        // Recent uploads name documents the index does not list yet; a folder delete refunds
        // the account.
        {
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:TransactWriteItems",
            "dynamodb:UpdateItem",
          ],
          resources: [accountsTable.arn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("admin-folders-rust");
        },
      },
    });

    const mcpKeyFn = new sst.aws.Function("McpKeyRust", {
      ...rustFunction,
      timeout: "10 seconds",
      memory: "128 MB",
      description: "List, create or revoke the caller's MCP keys",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "mcp-key" },
      permissions: [
        {
          actions: [
            "dynamodb:DeleteItem",
            "dynamodb:PutItem",
            "dynamodb:Query",
          ],
          resources: [accountsTable.arn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("mcp-key-rust");
        },
      },
    });

    const sessionFn = new sst.aws.Function("SessionRust", {
      ...rustFunction,
      timeout: "10 seconds",
      memory: "128 MB",
      description:
        "Start a 30-day session from a Shoo sign-in, or end sessions",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "session" },
      permissions: [
        {
          actions: [
            "dynamodb:DeleteItem",
            "dynamodb:PutItem",
            "dynamodb:Query",
          ],
          resources: [accountsTable.arn],
        },
        {
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:UpdateItem",
          ],
          resources: [rateLimitsTable.arn],
        },
      ],
      transform: {
        function: (a) => {
          a.name = name("session-rust");
        },
      },
    });

    // Runs the handler behind each MCP tool in process, so it needs their permissions.
    const mcpFn = new sst.aws.Function("McpRust", {
      ...rustFunction,
      // Matches AdminUpdate: a large retag outlives the 30 s API wait and must finish its cleanup.
      timeout: "60 seconds",
      memory: "128 MB",
      description: "Stateless MCP 2026-07-28 server for agents",
      environment: {
        ...embedEnv,
        CHEAPKB_FUNCTION: "mcp",
        INGEST_ADAPTER_NAME: ingestAdapterName,
      },
      permissions: [
        // delete_document removes every object and version under the document, as AdminDelete does.
        {
          actions: [
            "s3:ListBucketVersions",
            "s3:GetObject",
            "s3:DeleteObject",
            "s3:DeleteObjectVersion",
          ],
          resources: [storage.arn, pulumi.interpolate`${storage.arn}/*`],
        },
        { actions: ["s3:ListBucket"], resources: [storage.arn] },
        // add_document signs the S3 upload form with this role, as the Upload function does.
        {
          actions: ["s3:PutObject"],
          resources: [pulumi.interpolate`${storage.arn}/raw/*`],
        },
        {
          actions: [
            "dynamodb:BatchWriteItem",
            "dynamodb:DeleteItem",
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:Query",
            "dynamodb:TransactWriteItems",
            "dynamodb:UpdateItem",
          ],
          resources: [
            table.arn,
            accountsTable.arn,
            rateLimitsTable.arn,
            tagsTable.arn,
          ],
        },
        // A folder key's search and list check each document row in one batch read.
        { actions: ["dynamodb:BatchGetItem"], resources: [table.arn] },
        {
          actions: ["dynamodb:GetItem"],
          resources: [plansTable.arn],
        },
        {
          actions: ["dynamodb:Query"],
          resources: [pulumi.interpolate`${table.arn}/index/*`],
        },
        {
          actions: [
            "s3vectors:DeleteVectors",
            "s3vectors:GetVectors",
            "s3vectors:PutVectors",
            "s3vectors:QueryVectors",
          ],
          resources: [vectorIndexArn],
        },
        { actions: ["sqs:SendMessage"], resources: [pipelineQueue.arn] },
        // add_document starts its first upload without waiting for the S3 event.
        {
          actions: ["lambda:InvokeFunction"],
          resources: [ingestAdapterArn],
        },
        embeddingInvocationPermission,
      ],
      transform: {
        function: (a) => {
          a.name = name("mcp-rust");
        },
      },
    });

    // The S3 adapters keep their old names: S3 goes on calling the function it knew for minutes, and
    // an event that reaches a deleted function is lost, while one that fails here is retried.
    const ingestAdapterFn = new sst.aws.Function("IngestAdapter", {
      ...rustFunction,
      timeout: "60 seconds",
      memory: "128 MB",
      description:
        "Finalize uploads, clean replaced data, and queue document ingestion",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "ingest-adapter" },
      permissions: [
        {
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:UpdateItem",
            "dynamodb:Query",
            "dynamodb:TransactWriteItems",
            "dynamodb:DeleteItem",
            "dynamodb:BatchWriteItem",
          ],
          resources: [table.arn, accountsTable.arn],
        },
        { actions: ["dynamodb:GetItem"], resources: [plansTable.arn] },
        {
          actions: [
            "s3:GetObject",
            "s3:GetObjectVersion",
            "s3:ListBucketVersions",
            "s3:DeleteObject",
            "s3:DeleteObjectVersion",
          ],
          resources: [storage.arn, pulumi.interpolate`${storage.arn}/*`],
        },
        // HeadObject on a missing key returns 404 only with ListBucket; 403 otherwise.
        { actions: ["s3:ListBucket"], resources: [storage.arn] },
        {
          actions: ["s3vectors:DeleteVectors"],
          resources: [vectorIndexArn],
        },
        {
          actions: ["sqs:SendMessage"],
          resources: [pipelineQueue.arn, adapterDlq.arn],
        },
      ],
      retries: 2,
      transform: {
        function: (a) => {
          a.name = ingestAdapterName;
        },
        eventInvokeConfig: (a) => {
          a.destinationConfig = { onFailure: { destination: adapterDlq.arn } };
        },
      },
    });

    const cleanupAdapterFn = new sst.aws.Function("CleanupAdapter", {
      ...rustFunction,
      timeout: "300 seconds",
      memory: "128 MB",
      description:
        "Delete all derived data when a source file is removed from S3",
      environment: { ...baseEnv, CHEAPKB_FUNCTION: "cleanup-adapter" },
      permissions: [
        {
          actions: [
            "s3:GetObject",
            "s3:ListBucketVersions",
            "s3:DeleteObject",
            "s3:DeleteObjectVersion",
          ],
          resources: [storage.arn, pulumi.interpolate`${storage.arn}/*`],
        },
        // HeadObject on a missing key returns 404 only with ListBucket; 403 otherwise.
        { actions: ["s3:ListBucket"], resources: [storage.arn] },
        {
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:DeleteItem",
            "dynamodb:Query",
            "dynamodb:TransactWriteItems",
            "dynamodb:UpdateItem",
            "dynamodb:BatchWriteItem",
          ],
          resources: [table.arn, accountsTable.arn],
        },
        {
          actions: ["s3vectors:DeleteVectors"],
          resources: [vectorIndexArn],
        },
        { actions: ["sqs:SendMessage"], resources: [adapterDlq.arn] },
      ],
      retries: 2,
      transform: {
        function: (a) => {
          a.name = name("cleanup-adapter");
        },
        eventInvokeConfig: (a) => {
          a.destinationConfig = { onFailure: { destination: adapterDlq.arn } };
        },
      },
    });

    storage.notify({
      notifications: [
        {
          name: "ingest-adapter",
          function: ingestAdapterFn.arn,
          events: ["s3:ObjectCreated:Put", "s3:ObjectCreated:Post"],
          filterPrefix: "raw/",
        },
        {
          name: "cleanup-adapter",
          function: cleanupAdapterFn.arn,
          // Versioned deletes, including the adapter's own, create no marker.
          events: ["s3:ObjectRemoved:DeleteMarkerCreated"],
          filterPrefix: "raw/",
        },
      ],
    });

    new sst.aws.CronV2("Sweeper", {
      schedule: "rate(1 hour)",
      function: {
        ...rustFunction,
        timeout: "300 seconds",
        memory: "128 MB",
        description: "Retry or fail work left in the dead-letter queues",
        environment: {
          CHEAPKB_FUNCTION: "sweeper",
          ...baseEnv,
          PIPELINE_DLQ_URL: pipelineDlq.url,
          ADAPTER_DLQ_URL: adapterDlq.url,
        },
        permissions: [
          {
            actions: ["sqs:DeleteMessage", "sqs:ReceiveMessage"],
            resources: [pipelineDlq.arn, adapterDlq.arn],
          },
          { actions: ["sqs:SendMessage"], resources: [pipelineQueue.arn] },
          {
            actions: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
            resources: [table.arn],
          },
          {
            actions: ["lambda:InvokeFunction"],
            resources: [
              ingestAdapterFn.nodes.function.arn,
              pulumi.interpolate`${ingestAdapterFn.nodes.function.arn}:*`,
              cleanupAdapterFn.nodes.function.arn,
              pulumi.interpolate`${cleanupAdapterFn.nodes.function.arn}:*`,
            ],
          },
        ],
        transform: {
          function: (a, options) => {
            a.name = name("sweeper-rust");
            options.deleteBeforeReplace = false;
          },
        },
      },
    });

    // Verifies the session or Shoo token once per token per 5 minutes, so the route
    // Lambdas and requests without a token skip verification entirely.
    const authorizer = api.addAuthorizer({
      name: "shooRust",
      lambda: {
        function: {
          ...rustFunction,
          timeout: "10 seconds",
          memory: "128 MB",
          description: "Verify session tokens and Shoo ID tokens for the API",
          environment: {
            CHEAPKB_FUNCTION: "authorizer",
            ACCOUNTS_TABLE_NAME: accountsTable.name,
            APP_ORIGIN: baseEnv.APP_ORIGIN,
            DEPLOYMENT_STAGE: STAGE,
          },
          permissions: [
            { actions: ["dynamodb:GetItem"], resources: [accountsTable.arn] },
          ],
          transform: {
            function: (a) => {
              a.name = name("authorizer-rust");
            },
          },
        },
        ttl: "300 seconds",
      },
    });
    const auth = { auth: { lambda: authorizer.id } };

    api.route("POST /upload", uploadFn.arn, auth);
    api.route("POST /ingest", ingestFn.arn, auth);
    api.route("POST /query", queryFn.arn, auth);
    api.route("GET /documents", adminListFn.arn, auth);
    api.route("GET /documents/{id}", adminGetFn.arn, auth);
    api.route("POST /documents/{id}/reindex", adminReindexFn.arn, auth);
    api.route("PATCH /documents/{id}", adminUpdateFn.arn, auth);
    api.route("DELETE /documents/{id}", adminDeleteFn.arn, auth);
    api.route("GET /folders", adminListFn.arn, auth);
    api.route("POST /folders", adminFoldersFn.arn, auth);
    api.route("PATCH /folders", adminFoldersFn.arn, auth);
    api.route("DELETE /folders", adminFoldersFn.arn, auth);
    api.route("GET /tags", tagsListFn.arn, auth);
    api.route("POST /tags", tagsCreateFn.arn, auth);
    api.route("PATCH /tags/{name}", tagsUpdateFn.arn, auth);
    api.route("DELETE /tags/{name}", tagsDeleteFn.arn, auth);
    api.route("GET /account/usage", billingFn.arn, auth);
    api.route("GET /account", billingAccountFn.arn, auth);
    api.route("DELETE /account/data", accountResetFn.arn, auth);
    api.route("GET /account/mcp-keys", mcpKeyFn.arn, auth);
    api.route("POST /account/mcp-keys", mcpKeyFn.arn, auth);
    api.route("DELETE /account/mcp-keys/{id}", mcpKeyFn.arn, auth);
    api.route("POST /session", sessionFn.arn, auth);
    api.route("DELETE /session", sessionFn.arn, auth);
    api.route("DELETE /sessions", sessionFn.arn, auth);
    // The MCP Lambda checks the long-lived key on every call, so a revoke applies at once
    // and the shared Shoo authorizer's per-token cache never sees the key.
    api.route("ANY /mcp", mcpFn.arn);

    // This admin role lets the named repository's GitHub Actions production environment
    // deploy, so it exists only when the deployer names one.
    const deployRoleRepo = stageDeployRepo(STAGE);
    let deployRoleArn: $util.Output<string> | undefined;
    if (deployRoleRepo) {
      const githubOidc = new pulumiAws.iam.OpenIdConnectProvider("GithubOidc", {
        url: "https://token.actions.githubusercontent.com",
        clientIdLists: ["sts.amazonaws.com"],
      });
      const deployRole = new pulumiAws.iam.Role("GithubDeployRole", {
        name: name("github-deploy"),
        maxSessionDuration: 3600,
        assumeRolePolicy: githubOidc.arn.apply((providerArn) =>
          JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Allow",
                Principal: { Federated: providerArn },
                Action: "sts:AssumeRoleWithWebIdentity",
                Condition: {
                  StringEquals: {
                    "token.actions.githubusercontent.com:aud":
                      "sts.amazonaws.com",
                    "token.actions.githubusercontent.com:sub": `repo:${deployRoleRepo}:environment:production`,
                  },
                },
              },
            ],
          }),
        ),
      });
      new pulumiAws.iam.RolePolicyAttachment("GithubDeployRoleAdmin", {
        role: deployRole.name,
        policyArn: "arn:aws:iam::aws:policy/AdministratorAccess",
      });
      deployRoleArn = deployRole.arn;
    }

    return {
      apiEndpoint: apiUrl,
      webEndpoint: web.url,
      deployRoleArn: deployRoleArn,
    };
  },
});

/** Another profile of the same model, asked when the usual one is out of its limit. Vectors of
 * another model cannot be compared, so a wrong name stops the deploy. */
function spareModel(baseModelId: string): string {
  const spare = process.env.BEDROCK_SPARE_MODEL ?? "";
  const profiles = ["apac", "eu", "global", "us"].map(
    (prefix) => `${prefix}.${baseModelId}`,
  );
  if (spare && !profiles.includes(spare)) {
    throw new Error(`BEDROCK_SPARE_MODEL must be a profile of ${baseModelId}`);
  }

  return spare;
}

/** The owner/name of the repository whose GitHub Actions may deploy, on production only. */
function stageDeployRepo(stage: string): string | undefined {
  return stage === PROD_STAGE
    ? process.env.DEPLOY_ROLE_REPO || undefined
    : undefined;
}

/** Production serves the web app on DOMAIN and the API on api.DOMAIN/v1, from a
 * Route53 hosted zone for DOMAIN in the account. Other stages keep the AWS URLs. */
function stageDomain(stage: string): string | undefined {
  return stage === PROD_STAGE ? process.env.DOMAIN || undefined : undefined;
}
