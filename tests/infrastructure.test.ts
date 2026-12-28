import fs from "node:fs";
import { describe, expect, it } from "vitest";

describe("infrastructure hardening", () => {
  const config = fs.readFileSync("sst.config.ts", "utf8");

  it("enables partial SQS failures for the pipeline consumer", () => {
    expect(config.match(/partialResponses: true/g)).toHaveLength(1);
    // Any batch window can hold a lone message for 20 seconds.
    expect(config).not.toMatch(/window: "/);
    expect(config).toContain("size: 10");
  });

  // Every extra Lambda event source idle-polls ~260k SQS requests/month, so the
  // three stages must stay on one queue to fit the 1M free tier.
  it("keeps all pipeline stages on a single queue", () => {
    expect(config.match(/\.subscribe\(/g)).toHaveLength(1);
    expect(config).toContain("PIPELINE_QUEUE_URL: pipelineQueue.url");
  });

  // Arm costs 20% less per GB-second, and SST defaults to x86, so a function that
  // leaves the architecture out silently pays more.
  it("runs every Lambda on arm64", () => {
    const functions = config.match(/CHEAPKB_FUNCTION: "/g)!;
    expect(functions).toHaveLength(24);
    expect(config.match(/\.\.\.rustFunction,/g)).toHaveLength(24);
    expect(config).toMatch(/const rustFunction = \{\s+architecture: "arm64",/);
  });

  it("scopes vector permissions to the stage index", () => {
    expect(config).not.toContain('resources: ["*"]');
    expect(config).not.toContain("link:");
    expect(config).toContain("resources: [vectorIndexArn]");
    expect(config).toContain('"s3vectors:GetVectors"');
  });

  it("exposes metadata updates through a PATCH route the browser can reach", () => {
    expect(config).toContain('api.route("PATCH /documents/{id}"');
    // Without PATCH in the CORS allowlist the browser preflight fails and the
    // route is unreachable from the web app even though it deployed fine.
    expect(config).toContain(
      'allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"]',
    );
  });

  it("lets every function that checks for an object tell a missing object from a denied one", () => {
    // HeadObject and GetObject need s3:GetObject, and return 404 instead of 403
    // for a missing key only with s3:ListBucket.
    for (const name of [
      "AdminDeleteRust",
      "AdminGetRust",
      "CleanupAdapter",
      "IngestAdapter",
    ]) {
      const block = config.slice(
        config.indexOf(`new sst.aws.Function("${name}"`) + 1,
      );
      const fn = block.slice(0, block.indexOf("new sst.aws.Function("));
      expect(fn).toContain('"s3:GetObject"');
      expect(fn).toContain('actions: ["s3:ListBucket"]');
    }
  });

  it("grants vector writes only to the embed and update functions, and MCP, which runs update", () => {
    expect(config.match(/"s3vectors:PutVectors"/g)).toHaveLength(3);
  });

  it("writes no chunk objects and reads them only for legacy search results", () => {
    const fnBlock = (marker: string): string => {
      const block = config.slice(config.indexOf(marker) + 1);
      return block.slice(0, block.indexOf("new sst.aws.Function("));
    };
    const pipeline = config.slice(
      config.indexOf("pipelineQueue.subscribe("),
      config.indexOf('new sst.aws.Function("QueryRust"'),
    );
    expect(pipeline).not.toContain("chunks/*");
    // Retagging touches only META and vectors, so the update function has no storage access.
    expect(fnBlock('new sst.aws.Function("AdminUpdateRust"')).not.toContain(
      "storage.arn",
    );
    expect(fnBlock('new sst.aws.Function("AdminReindexRust"')).not.toContain(
      "storage.arn",
    );
    expect(fnBlock('new sst.aws.Function("QueryRust"')).toContain(
      "${storage.arn}/chunks/*",
    );
  });

  it("refuses to provision into the wrong AWS account", () => {
    // Resource names embed the account, so a wrong caller would silently build a
    // parallel stack elsewhere rather than fail.
    expect(config).toContain("process.env.AWS_ACCOUNT_ID");
    expect(config).toContain("Refusing to deploy as account");
  });

  it("creates the admin deploy role only for a repository the deployer names", () => {
    const workflow = fs.readFileSync(".github/workflows/deploy.yml", "utf8");

    expect(config).toContain("process.env.DEPLOY_ROLE_REPO || undefined");
    expect(config).toContain("if (deployRoleRepo) {");
    expect(config).toContain("`repo:${deployRoleRepo}:environment:production`");
    expect(config).not.toContain("beeblastco/cheapkb");
    // CI runs as this role, so a deploy that leaves the repository out deletes it.
    expect(workflow).toContain("DEPLOY_ROLE_REPO: ${{ github.repository }}");
  });

  it("limits Bedrock access to invoking the embedding model", () => {
    expect(config).toContain('actions: ["bedrock:InvokeModel"]');
    expect(config).toContain("resources: embeddingModelResources");
    // Every Bedrock ARN names the model or a profile of it, the optional spare included.
    expect(
      new Set(config.match(/(?:foundation-model|inference-profile)\/[^`]+/g)),
    ).toEqual(
      new Set([
        "foundation-model/${embeddingBaseModelId}",
        "inference-profile/${embeddingModelId}",
        "inference-profile/${id}",
      ]),
    );
    expect(config).toContain("spareModel(embeddingBaseModelId)");
    expect(config).toContain("(prefix) => `${prefix}.${baseModelId}`");
    expect(config).toContain("if (spare && !profiles.includes(spare))");
    expect(config.match(/embeddingInvocationPermission/g)?.length).toBe(4);
    expect(config).not.toContain('sts:AssumeRole"');
  });

  it("expires noncurrent object versions", () => {
    expect(config).toContain("BucketLifecycleConfigurationV2");
    expect(config).toContain("noncurrentDays: 7");
  });

  it("keeps Bedrock invocation logs in S3 without a trigger Lambda", () => {
    expect(config).toContain("if (STAGE === PROD_STAGE)");
    expect(config).toContain("InvocationLoggingConfiguration");
    expect(config).toContain("s3Config:");
    expect(config).toContain("embeddingDataDeliveryEnabled: false");
    expect(config).toContain("imageDataDeliveryEnabled: false");
    expect(config).toContain("textDataDeliveryEnabled: false");
    expect(config).toContain("expiration: { days: 7 }");
  });

  it("gives the ingest adapter the timeout its late-upload margin assumes", () => {
    const adapter = fs.readFileSync("functions/s3/ingest_adapter.rs", "utf8");
    const margin = /const INVOCATION_MS: i64 = (\d+) \* 1000;/.exec(
      adapter,
    )?.[1];
    const ingest = config.slice(
      config.indexOf('new sst.aws.Function("IngestAdapter"'),
    );
    const timeout = /timeout: "(\d+) seconds"/.exec(ingest)?.[1];

    expect(margin).toBeDefined();
    expect(timeout).toBe(margin);
  });
});
