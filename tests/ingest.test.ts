import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SQSClient } from "@aws-sdk/client-sqs";
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.INGEST_ADAPTER_NAME = "ingest-adapter";
});

import { jsonApiEvent } from "./helpers/events";
import { rustHandler } from "./helpers/rust";

const handler = rustHandler("ingest");

const dynamoMock = mockClient(DynamoDBDocumentClient);
const lambdaMock = mockClient(LambdaClient);
const s3Mock = mockClient(S3Client);
const sqsMock = mockClient(SQSClient);

describe("ingest status", () => {
  beforeEach(() => {
    dynamoMock.reset();
    lambdaMock.reset();
    s3Mock.reset();
    sqsMock.reset();
    s3Mock
      .on(HeadObjectCommand)
      .resolves({ ContentLength: 20, VersionId: "v1" });
  });

  it("hides a document of another user or outside the key's folder, and starts neither", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: {
        folder: "a/",
        sourceKey: "raw/doc-1/a.txt",
        status: "UPLOADED",
        userId: "owner",
      },
    });
    const from = (caller: object): unknown => ({
      ...jsonApiEvent({ documentId: "doc-1" }),
      requestContext: { authorizer: { lambda: caller } },
    });

    const stranger = await handler(from({ userId: "user-b" }));
    const folderKey = await handler(from({ userId: "owner", folder: "b/" }));

    expect([stranger.statusCode, folderKey.statusCode]).toEqual([404, 404]);
    expect(s3Mock.calls()).toHaveLength(0);
    expect(lambdaMock.calls()).toHaveLength(0);
  });

  it("starts a landed first upload once through the adapter, never charging or queueing itself", async () => {
    const document = {
      sourceKey: "raw/doc-1/a.txt",
      status: "UPLOADED",
      userId: "owner",
    };
    dynamoMock
      .on(GetCommand)
      .resolvesOnce({ Item: document })
      // A pending replacement and a started document are left to S3's event.
      .resolvesOnce({ Item: { ...document, replacementToken: "token" } })
      .resolvesOnce({ Item: { ...document, status: "QUEUED" } });

    const response = await handler(jsonApiEvent({ documentId: "doc-1" }));
    await handler(jsonApiEvent({ documentId: "doc-1" }));
    await handler(jsonApiEvent({ documentId: "doc-1" }));

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body!)).toEqual({
      documentId: "doc-1",
      status: "UPLOADED",
    });
    const starts = lambdaMock.commandCalls(InvokeCommand);
    expect(starts).toHaveLength(1);
    expect(starts[0].args[0].input.InvocationType).toBe("Event");
    expect(JSON.parse(String(starts[0].args[0].input.Payload))).toEqual({
      Records: [
        {
          s3: {
            object: { key: "raw/doc-1/a.txt", size: 20, versionId: "v1" },
          },
        },
      ],
    });
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(sqsMock.calls()).toHaveLength(0);
  });

  it("still reports status when the file has not landed or the start fails", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: {
        sourceKey: "raw/doc-1/a.txt",
        status: "UPLOADED",
        userId: "owner",
      },
    });
    s3Mock.on(HeadObjectCommand).rejectsOnce(new Error("NotFound"));
    lambdaMock.on(InvokeCommand).rejects(new Error("throttled"));

    const early = await handler(jsonApiEvent({ documentId: "doc-1" }));
    expect(lambdaMock.calls()).toHaveLength(0);
    const refused = await handler(jsonApiEvent({ documentId: "doc-1" }));

    expect([early.statusCode, refused.statusCode]).toEqual([200, 200]);
  });
});
