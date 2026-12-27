import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import type { SQSEvent } from "aws-lambda";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sqsEvent } from "./helpers/events";
import { rustHandler } from "./helpers/rust";

const pipeline = rustHandler("pipeline");
const dynamoMock = mockClient(DynamoDBDocumentClient);

describe("pipeline dispatcher", () => {
  beforeEach(() => {
    // Every document is gone, so each stage drops its record after its own first step.
    dynamoMock.reset();
    dynamoMock.on(GetCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("fails records with a missing, unknown or unparseable stage and runs the rest", async () => {
    const result = await pipeline(
      batch(
        ["m1", "not-json"],
        ["m2", JSON.stringify({ documentId: "d2" })],
        ["m3", JSON.stringify({ stage: "nope", documentId: "d3" })],
        ["m4", JSON.stringify({ stage: "move", documentId: "d4", to: "A/" })],
        ["m5", embedBody("d5")],
      ),
    );

    expect(result.batchItemFailures).toEqual([
      { itemIdentifier: "m1" },
      { itemIdentifier: "m2" },
      { itemIdentifier: "m3" },
    ]);
    expect(readDocuments()).toEqual(
      expect.arrayContaining(["DOC#d4", "DOC#d5"]),
    );
  });

  it("reads a document once for all of a batch's embed records", async () => {
    await pipeline(batch(["m1", embedBody("d1")], ["m2", embedBody("d1")]));

    const reads = dynamoMock
      .commandCalls(GetCommand)
      .filter((call) => !call.args[0].input.ConsistentRead);
    expect(reads).toHaveLength(1);
  });

  it("isolates a failing stage so other stages still commit", async () => {
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.Key?.pk === "DOC#d2") throw new Error("boom");
      return {};
    });

    const result = await pipeline(
      batch(
        ["m1", JSON.stringify({ stage: "move", documentId: "d1", to: "A/" })],
        ["m2", embedBody("d2")],
        ["m3", embedBody("d3")],
      ),
    );

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "m2" }]);
  });
});

function batch(...bodies: Array<[string, string]>): SQSEvent {
  return {
    Records: bodies.flatMap(
      ([messageId, body]) => sqsEvent(messageId, body).Records,
    ),
  };
}

function embedBody(documentId: string): string {
  return JSON.stringify({
    stage: "embed",
    documentId: documentId,
    chunkId: "chunk-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    modality: "text",
    text: "hello",
  });
}

function readDocuments(): string[] {
  return dynamoMock
    .commandCalls(GetCommand)
    .map((call) => call.args[0].input.Key!.pk);
}
