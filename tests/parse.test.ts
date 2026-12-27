import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  SendMessageBatchCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sqsEvent } from "./helpers/events";
import { rustHandler } from "./helpers/rust";

const parse = rustHandler("parse");
const pipeline = rustHandler("pipeline");
// The SHA-256 of "owner", which SQS uses to share its deliveries between customers.
const OWNER_GROUP =
  "4c1029697ee358715d3a14a2add817c4b01651440de808371f78165ac90dc581";
const PIPELINE_QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/1/pipeline";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const sqsMock = mockClient(SQSClient);

const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const W =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
// A Dutch Word file: the heading style id is localized, its name is not.
const STYLES = `<w:styles ${W}><w:style w:type="paragraph" w:styleId="Kop1"><w:name w:val="heading 1"/></w:style></w:styles>`;
const COMMENTS = `<w:comments ${W}><w:comment w:id="7"><w:p><w:r><w:annotationRef/></w:r><w:r><w:t>Codes: MOT</w:t></w:r></w:p><w:p><w:r><w:t>Memo: trigger</w:t></w:r></w:p></w:comment></w:comments>`;
const DOCUMENT = `<?xml version="1.0" encoding="UTF-8"?>
<w:document ${W}><w:body>
<w:p><w:pPr><w:pStyle w:val="Kop1"/><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Interview 1</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">I felt </w:t></w:r><w:del><w:r><w:delText>very </w:delText></w:r></w:del><w:r><w:t>sluggish &amp; guilty.</w:t></w:r><w:r><w:commentReference w:id="7"/></w:r><w:r><w:commentReference w:id="7"/></w:r><w:r><w:t xml:space="preserve"> Then 007 rides, it&#8217;s COVID</w:t><w:noBreakHyphen/><w:t>19.</w:t></w:r></w:p>
<w:p/>
<w:p><w:r><w:t xml:space="preserve">Plain </w:t></w:r><w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t xml:space="preserve">Motivated </w:t></w:r><w:r><w:rPr/><w:lastRenderedPageBreak/></w:r><w:proofErr w:type="spellStart"/><w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t xml:space="preserve">by guilt </w:t></w:r><w:r><w:t xml:space="preserve">then </w:t></w:r><w:r><w:rPr><w:highlight w:val="darkYellow"/></w:rPr><w:t>habit</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:shd w:val="clear" w:color="auto" w:fill="c5e0b3"/></w:rPr><w:t xml:space="preserve">Coded </w:t></w:r><w:r><w:rPr><w:shd w:val="clear" w:color="auto" w:fill="C5E0B3"/></w:rPr><w:t>passage</w:t></w:r><w:r><w:t xml:space="preserve"> and </w:t></w:r><w:r><w:rPr><w:highlight w:val="cyan"/><w:shd w:val="clear" w:color="auto" w:fill="C5E0B3"/></w:rPr><w:t>both</w:t></w:r><w:r><w:rPr><w:shd w:val="clear" w:color="auto" w:fill="auto"/></w:rPr><w:t xml:space="preserve"> plain</w:t></w:r></w:p>
<w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="C5E0B3"/></w:pPr><w:r><w:rPr><w:shd w:val="clear" w:color="auto" w:fill="C5E0B3"/></w:rPr><w:t xml:space="preserve">Whole </w:t></w:r><w:r><w:t xml:space="preserve">mixed </w:t></w:r><w:r><w:rPr><w:shd w:val="clear" w:color="auto" w:fill="C5E0B3"/></w:rPr><w:t xml:space="preserve">paragraph</w:t></w:r></w:p>
<w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="C5E0B3"/></w:pPr><w:r><w:rPr><w:shd w:val="clear" w:color="auto" w:fill="C5E0B3"/></w:rPr><w:t xml:space="preserve">Ends </w:t></w:r><w:r><w:t xml:space="preserve">plain</w:t></w:r></w:p>
<w:p><w:r><w:t>Before</w:t></w:r><w:r><w:pict><w:txbxContent><w:p><w:r><w:t>boxed</w:t></w:r></w:p></w:txbxContent></w:pict></w:r></w:p>
<w:p><w:pPr><w:numPr><w:numId w:val="0"/></w:numPr><w:pPrChange><w:pPr><w:pStyle w:val="Kop1"/></w:pPr></w:pPrChange></w:pPr><w:r><w:t>No longer a list or heading</w:t></w:r></w:p>
<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="3"/></w:numPr></w:pPr><w:r><w:t>Nested point</w:t></w:r></w:p>
<w:p><w:pPr><w:numPr><w:ilvl w:val="-1"/><w:numId w:val="3"/></w:numPr></w:pPr><w:r><w:t>Broken level</w:t></w:r></w:p>
<mc:AlternateContent><mc:Choice Requires="wps"><w:p><w:r><w:t>Chosen</w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>Fallback copy</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>
<w:del><w:p><w:r><w:t>Deleted paragraph</w:t></w:r></w:p></w:del>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Code</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Definition</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Example</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>AUT</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>In control | free \\| easy</w:t></w:r></w:p><w:p><w:r><w:t>of pace</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Any class</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Merged</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Last</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:trPr><w:del w:id="8" w:author="A" w:date="2026-01-01T00:00:00Z"/></w:trPr><w:tc><w:p><w:r><w:t>Deleted row</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="C5E0B3"/></w:tcPr><w:p><w:r><w:rPr><w:shd w:val="clear" w:color="auto" w:fill="C5E0B3"/></w:rPr><w:t>Kept</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:cellDel w:id="9" w:author="A" w:date="2026-01-01T00:00:00Z"/></w:tcPr><w:p><w:r><w:t>Deleted cell</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:tcPr><w:gridSpan w:val="1.5"/></w:tcPr><w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="FFE599"/></w:pPr><w:r><w:t>Odd span</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
<w:sectPr/></w:body></w:document>`;

/** The chunk ids each embed message sent carries, in order. */
function embedChunkIds(): string[][] {
  return sqsMock
    .commandCalls(SendMessageBatchCommand)
    .flatMap((call) => call.args[0].input.Entries ?? [])
    .map((entry) => JSON.parse(String(entry.MessageBody)))
    .map((body) =>
      (body.chunks ?? [body]).map(
        (chunk: { chunkId: string }) => chunk.chunkId,
      ),
    );
}

function parseRecord(): ReturnType<typeof sqsEvent> {
  return sqsEvent(
    "parse-docx",
    JSON.stringify({
      documentId: "doc-1",
      sourceKey: "raw/doc-1/transcript.docx",
      mimeType: DOCX,
    }),
  );
}

function storeSource(bytes: Uint8Array): void {
  s3Mock.on(GetObjectCommand).resolves({
    Body: { transformToByteArray: async () => bytes } as any,
  });
}

/** Stores a text upload whose parsed pages read back as written, and returns its parse message. */
function storeText(
  text: string,
  receiveCount = 1,
): ReturnType<typeof sqsEvent> {
  storeSource(strToU8(text));
  s3Mock
    .on(GetObjectCommand, { Key: "parsed/doc-1/v1/pages.json" })
    .callsFake(() => ({
      Body: {
        transformToString: async () =>
          s3Mock.commandCalls(PutObjectCommand).at(-1)?.args[0].input.Body,
      },
    }));

  return sqsEvent(
    "parse-text",
    JSON.stringify({
      stage: "parse",
      documentId: "doc-1",
      sourceKey: "raw/doc-1/notes.txt",
      mimeType: "text/plain",
    }),
    receiveCount,
  );
}

/** Rewrites a one-file zip so its local and central headers both say the file unzips to 1 byte. */
function zipClaimingOneByte(zip: Uint8Array): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  view.setUint32(22, 1, true);
  view.setUint32(view.getUint32(zip.length - 6, true) + 24, 1, true);

  return zip;
}

describe("parse stage for Word files", () => {
  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
    sqsMock.reset();
    dynamoMock.on(UpdateCommand).resolves({});
    s3Mock.on(PutObjectCommand).resolves({});
    sqsMock.on(SendMessageCommand).resolves({});
  });

  it("indexes a Word file as Markdown with its comments inline", async () => {
    storeSource(
      zipSync({
        "[Content_Types].xml": strToU8("<Types/>"),
        "word/comments.xml": strToU8(COMMENTS),
        "word/document.xml": strToU8(DOCUMENT),
        "word/styles.xml": strToU8(STYLES),
      }),
    );

    const result = await parse(parseRecord());

    expect(result.batchItemFailures).toEqual([]);
    const markdown = [
      "# Interview 1",
      "I felt sluggish & guilty. [Comment: Codes: MOT Memo: trigger] Then 007 rides, it’s COVID-19.",
      "Plain [Highlight yellow: Motivated by guilt] then [Highlight dark yellow: habit]",
      "[Shading #C5E0B3: Coded passage] and [Highlight cyan: both] plain",
      "[Shading #C5E0B3: Whole mixed paragraph]",
      "[Shading #C5E0B3: Ends plain]",
      "Before\nboxed",
      "No longer a list or heading",
      "  - Nested point",
      "- Broken level",
      "Chosen",
      "| Code | Definition | Example |\n| --- | --- | --- |\n| AUT | In control \\| free \\\\\\| easy of pace | Any class |\n| Merged |  | Last |\n| [Shading #C5E0B3: Kept] |\n| [Shading #FFE599: Odd span] |",
    ].join("\n\n");
    const puts = s3Mock
      .commandCalls(PutObjectCommand)
      .map((call) => call.args[0].input);
    expect(puts[0]).toMatchObject({
      Key: "parsed/doc-1/v1/document.md",
      Body: markdown,
      ContentType: "text/markdown; charset=utf-8",
    });
    expect(puts[1].Key).toBe("parsed/doc-1/v1/pages.json");
    expect(JSON.parse(String(puts[1].Body))).toMatchObject({
      parserVersion: "docx-v1",
      pageCount: 1,
      pages: [{ pageNumber: 1, text: markdown }],
    });
    expect(
      JSON.parse(
        String(
          sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.MessageBody,
        ),
      ),
    ).toEqual({
      stage: "chunk",
      documentId: "doc-1",
      parsedKey: "parsed/doc-1/v1/pages.json",
      reindexedAt: "",
    });
  });

  it.each([
    [
      "a zip with no word/document.xml",
      zipSync({ "word/styles.xml": strToU8(STYLES) }),
      /^Could not read Word document: no document body$/,
    ],
    [
      "XML nested deeper than the parser allows",
      zipSync({ "word/document.xml": strToU8("<w:sdt>".repeat(200)) }),
      /^Could not read Word document: Maximum nested tags exceeded$/,
    ],
    [
      "an XML error that repeats the file, stored short",
      zipSync({
        "word/document.xml": strToU8(
          `<!DOCTYPE d [<!NOTATION ${"x".repeat(500_000)}>]>`,
        ),
      }),
      /^Could not read Word document: .{1,470}$/s,
    ],
    [
      "a zip with more parts than any Word file",
      zipSync({
        ...Object.fromEntries(
          Array.from({ length: 10_001 }, (_, i) => [
            `media/${i}`,
            new Uint8Array(0),
          ]),
        ),
        "word/document.xml": strToU8(DOCUMENT),
      }),
      /^Word document has more than 10000 parts$/,
    ],
    [
      "XML over the 10 MB limit, even when the zip says it is 1 byte",
      zipClaimingOneByte(
        zipSync(
          { "word/document.xml": new Uint8Array(10 * 1024 * 1024 + 1) },
          { level: 1 },
        ),
      ),
      /^Word document exceeds the 10 MB text limit$/,
    ],
  ])("fails %s without a retry", async (_, bytes, message) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    storeSource(bytes);

    const result = await parse(parseRecord());

    expect(result.batchItemFailures).toEqual([]);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    const failure = dynamoMock
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input.ExpressionAttributeValues ?? {})
      .find((values) => values[":s"] === "FAILED");
    expect(failure?.[":e"]).toMatch(message);
  });
});

describe("parse stage for a document deleted meanwhile", () => {
  const gone = new ConditionalCheckFailedException({
    message: "gone",
    $metadata: {},
  });

  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
    sqsMock.reset();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    storeSource(zipSync({ "word/document.xml": strToU8(DOCUMENT) }));
    s3Mock.on(PutObjectCommand).resolves({});
    s3Mock.on(ListObjectVersionsCommand).resolves({
      Versions: [{ Key: "parsed/doc-1/v1/pages.json", VersionId: "v1" }],
    });
    s3Mock.on(DeleteObjectsCommand).resolves({});
  });

  it.each([
    ["its row is gone", undefined],
    ["its delete is still running", { status: "DELETING" }],
  ])("removes the text it wrote when %s", async (_, row) => {
    dynamoMock.on(UpdateCommand).resolvesOnce({}).rejects(gone);
    dynamoMock.on(GetCommand).resolves({ Item: row });

    const result = await parse(parseRecord());

    expect(result.batchItemFailures).toEqual([]);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(2);
    expect(
      s3Mock.commandCalls(ListObjectVersionsCommand)[0].args[0].input.Prefix,
    ).toBe("parsed/doc-1/");
    expect(
      s3Mock.commandCalls(DeleteObjectsCommand)[0].args[0].input.Delete
        ?.Objects,
    ).toEqual([{ Key: "parsed/doc-1/v1/pages.json", VersionId: "v1" }]);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it("removes text an earlier crashed attempt left, on the redelivery", async () => {
    dynamoMock.on(UpdateCommand).rejects(gone);
    dynamoMock.on(GetCommand).resolves({});

    await parse(parseRecord());

    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(1);
  });

  it("keeps the text of a document that is already indexed", async () => {
    dynamoMock.on(UpdateCommand).rejects(gone);
    dynamoMock.on(GetCommand).resolves({ Item: { status: "EMBEDDED" } });

    const result = await parse(parseRecord());

    expect(result.batchItemFailures).toEqual([]);
    expect(s3Mock.commandCalls(ListObjectVersionsCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
  });

  it("retries the message when the text cannot be removed", async () => {
    dynamoMock.on(UpdateCommand).resolvesOnce({}).rejects(gone);
    dynamoMock.on(GetCommand).resolves({});
    s3Mock.on(DeleteObjectsCommand).rejects(new Error("S3 is down"));

    const result = await parse(parseRecord());

    expect(result.batchItemFailures).toEqual([
      { itemIdentifier: "parse-docx" },
    ]);
  });
});

describe("parse stage for a file replaced meanwhile", () => {
  const reindexedAt = "2026-01-01T00:00:00.000Z";
  let document: Record<string, unknown>;

  /** Applies the reindexedAt conditions, and finishes a replacement right after one status. */
  function replaceAfter(status: string): void {
    document = { userId: "owner" };
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      const condition = input.ConditionExpression;
      const values = input.ExpressionAttributeValues;
      if (
        (condition.endsWith("attribute_not_exists(reindexedAt)") &&
          document.reindexedAt !== undefined) ||
        (condition.includes("reindexedAt = :reindexedAt") &&
          document.reindexedAt !== values[":reindexedAt"]) ||
        (condition.includes("OR reindexedAt = :parsedAfter") &&
          document.reindexedAt !== undefined &&
          document.reindexedAt !== values[":parsedAfter"])
      ) {
        throw new ConditionalCheckFailedException({
          $metadata: {},
          message: "replaced",
        });
      }
      const Attributes = { ...document };
      if (values[":s"] === status) {
        document.reindexedAt = reindexedAt;
      }
      return { Attributes: Attributes };
    });
  }

  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
    sqsMock.reset();
    dynamoMock.on(GetCommand).callsFake(() => ({ Item: document }));
    dynamoMock.on(PutCommand).resolves({});
    s3Mock.on(PutObjectCommand).resolves({ VersionId: "old-text" });
    s3Mock.on(DeleteObjectCommand).resolves({});
    sqsMock.on(SendMessageCommand).resolves({});
    sqsMock.on(SendMessageBatchCommand).resolves({});
  });

  it("indexes nothing and removes the text it wrote when the replacement finished first", async () => {
    replaceAfter("PARSING");

    const result = await pipeline(storeText("Old text"));

    expect(result.batchItemFailures).toEqual([]);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(sqsMock.calls()).toHaveLength(0);
    // Only its own version goes, so the new file's text under the same key is served again.
    expect(
      s3Mock
        .commandCalls(DeleteObjectCommand)
        .map((call) => call.args[0].input),
    ).toMatchObject([
      { Key: "parsed/doc-1/v1/pages.json", VersionId: "old-text" },
    ]);
  });

  it("does not chunk the old text when the replacement finishes after the parse", async () => {
    replaceAfter("PARSED");

    const result = await pipeline(storeText("Old text"));

    expect(result.batchItemFailures).toEqual([]);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(sqsMock.calls()).toHaveLength(0);
  });
});

describe("chunking inside the parse invocation", () => {
  const chunkMessage =
    '{"stage":"chunk","documentId":"doc-1","parsedKey":"parsed/doc-1/v1/pages.json","reindexedAt":""}';

  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
    sqsMock.reset();
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({ Attributes: { userId: "owner" } });
    s3Mock.on(PutObjectCommand).resolves({});
    sqsMock.on(SendMessageCommand).resolves({});
    sqsMock.on(SendMessageBatchCommand).resolves({});
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends one embed message and no chunk message for one small document", async () => {
    s3Mock.on(PutObjectCommand).resolves({ VersionId: "own-text" });
    // 60,000 characters, the most that fit 100 chunks at one token each.
    const result = await pipeline(storeText("hello ".repeat(10_000)));

    expect(result.batchItemFailures).toEqual([]);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(embedChunkIds()).toEqual([
      Array.from({ length: 17 }, (_, index) => `chunk_doc-1_${index}`),
    ]);
    expect(
      s3Mock
        .commandCalls(PutObjectCommand)
        .map((call) => call.args[0].input.Key),
    ).toEqual(["parsed/doc-1/v1/pages.json"]);
    // Another parse may have written the key since, so it chunks the version it wrote.
    expect(
      s3Mock.commandCalls(GetObjectCommand).at(-1)?.args[0].input,
    ).toMatchObject({
      Key: "parsed/doc-1/v1/pages.json",
      VersionId: "own-text",
    });
  });

  it("queues only a chunk message for a large document or a shared invocation", async () => {
    await pipeline(storeText(`${"hello ".repeat(10_000)}!`));
    // Any second record counts, even one of another stage or that cannot be routed.
    const { Records } = storeText("Hello world");
    const result = await pipeline({
      Records: [...Records, ...sqsEvent("junk", "not-json").Records],
    });

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "junk" }]);
    expect(
      sqsMock
        .commandCalls(SendMessageCommand)
        .map((call) => call.args[0].input),
    ).toEqual([
      {
        QueueUrl: PIPELINE_QUEUE_URL,
        MessageBody: chunkMessage,
        MessageGroupId: OWNER_GROUP,
      },
      {
        QueueUrl: PIPELINE_QUEUE_URL,
        MessageBody: chunkMessage,
        MessageGroupId: OWNER_GROUP,
      },
    ]);
    expect(embedChunkIds()).toEqual([]);
  });

  it("queues a delayed chunk message when the embeds cannot be queued", async () => {
    sqsMock.on(SendMessageBatchCommand).rejects(new Error("SQS unavailable"));

    // The third parse delivery is still the chunk stage's first attempt.
    const result = await pipeline(storeText("hello ".repeat(10_000), 3));

    expect(result.batchItemFailures).toEqual([]);
    expect(
      sqsMock
        .commandCalls(SendMessageCommand)
        .map((call) => call.args[0].input),
    ).toEqual([
      {
        QueueUrl: PIPELINE_QUEUE_URL,
        MessageBody: chunkMessage,
        DelaySeconds: 900,
        MessageGroupId: OWNER_GROUP,
      },
    ]);
    expect(
      sqsMock
        .commandCalls(SendMessageBatchCommand)[0]
        .args[0].input.Entries!.every(
          (entry) => entry.MessageGroupId === OWNER_GROUP,
        ),
    ).toBe(true);
    const errors = dynamoMock
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input.ExpressionAttributeValues ?? {})
      .filter((values) => values[":f"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ ":f": "CHUNKING", ":r": 1 });
    expect(errors[0]).not.toHaveProperty(":s");
  });

  it("fails a document over the chunk limit for good", async () => {
    vi.stubEnv("MAX_CHUNKS_PER_DOCUMENT", "1");

    const result = await pipeline(storeText("hello ".repeat(1300)));

    expect(result.batchItemFailures).toEqual([]);
    expect(sqsMock.calls()).toHaveLength(0);
    expect(
      dynamoMock.commandCalls(UpdateCommand).at(-1)?.args[0].input
        .ExpressionAttributeValues,
    ).toMatchObject({
      ":e": "Document exceeds the 1 chunk limit",
      ":f": "CHUNKING",
      ":s": "FAILED",
    });
  });

  it("drops a document deleted between its parse and its chunks", async () => {
    // The delete marks the row before it clears S3, so text stored before PARSED is never left.
    let writesBeforeParsed = 0;
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      if (input.ExpressionAttributeValues[":s"] === "PARSED") {
        writesBeforeParsed = s3Mock.commandCalls(PutObjectCommand).length;
      }
      if (input.ExpressionAttributeValues[":s"] === "CHUNKED") {
        throw new ConditionalCheckFailedException({
          $metadata: {},
          message: "deleted",
        });
      }
      return { Attributes: { userId: "owner" } };
    });

    const result = await pipeline(storeText("Hello world"));

    expect(result.batchItemFailures).toEqual([]);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
    expect(writesBeforeParsed).toBe(1);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
    expect(sqsMock.calls()).toHaveLength(0);
  });

  it("embeds only the unfinished chunks when the parse message is redelivered after a crash", async () => {
    dynamoMock.on(PutCommand).callsFake((input) => {
      if (
        input.Item.chunkId === "chunk_doc-1_0" &&
        input.ConditionExpression ===
          "attribute_not_exists(pk) OR #s <> :embedded AND (attribute_not_exists(embedClaimedAt) OR embedClaimedAt < :expired)"
      ) {
        throw new ConditionalCheckFailedException({
          $metadata: {},
          message: "already embedded",
        });
      }
      return {};
    });

    const result = await pipeline(storeText("hello ".repeat(1200), 2));

    expect(result.batchItemFailures).toEqual([]);
    expect(embedChunkIds()).toEqual([["chunk_doc-1_1"]]);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });
});

describe("a stage that a brief AWS error stops", () => {
  const parsedKey = "parsed/doc-1/v1/pages.json";
  const unavailable = Object.assign(new Error("Please try again"), {
    name: "ServiceUnavailable",
    $metadata: { httpStatusCode: 503 },
  });

  /** Every message sent on its own, with its delay. */
  const sent = (): unknown[] =>
    sqsMock.commandCalls(SendMessageCommand).map((call) => {
      const { DelaySeconds, MessageBody } = call.args[0].input;
      return [DelaySeconds, JSON.parse(MessageBody!)];
    });
  const parseBody = (resends?: number): Record<string, unknown> => ({
    stage: "parse",
    documentId: "doc-1",
    sourceKey: "raw/doc-1/notes.txt",
    mimeType: "text/plain",
    ...(resends === undefined ? {} : { resends: resends }),
  });

  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
    sqsMock.reset();
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({ Attributes: { userId: "owner" } });
    s3Mock.on(PutObjectCommand).resolves({});
    sqsMock.on(SendMessageCommand).resolves({});
    sqsMock.on(SendMessageBatchCommand).resolves({});
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it.each([
    ["DynamoDB", () => dynamoMock.on(UpdateCommand).rejects(unavailable)],
    ["an S3 read", () => s3Mock.on(GetObjectCommand).rejects(unavailable)],
    ["an S3 write", () => s3Mock.on(PutObjectCommand).rejects(unavailable)],
  ])("sends the parse message again soon after %s fails", async (_, fail) => {
    const event = storeText("Hello world");
    Object.assign(event.Records[0].attributes, { MessageGroupId: OWNER_GROUP });
    fail();

    const result = await pipeline(event);

    expect(result.batchItemFailures).toEqual([]);
    expect(sent()).toEqual([[10, parseBody(1)]]);
    // The copy keeps the customer's group, so it waits its turn like the first message.
    expect(
      sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.MessageGroupId,
    ).toBe(OWNER_GROUP);
  });

  it("sends only the chunk message again when chunking cannot read the text", async () => {
    const event = storeText("Hello world");
    s3Mock.on(GetObjectCommand, { Key: parsedKey }).rejects(unavailable);

    const result = await pipeline(event);

    expect(result.batchItemFailures).toEqual([]);
    expect(sent()).toEqual([
      [
        10,
        {
          stage: "chunk",
          documentId: "doc-1",
          parsedKey: parsedKey,
          reindexedAt: "",
          resends: 1,
        },
      ],
    ]);
  });

  it("keeps the three receives for an outage that outlasts six resends", async () => {
    storeText("Hello world");
    s3Mock.on(GetObjectCommand).rejects(unavailable);
    const deliver = (resends: number): Promise<any> =>
      pipeline(sqsEvent("parse-text", JSON.stringify(parseBody(resends))));

    const sixth = await deliver(5);
    const seventh = await deliver(6);

    expect(sixth.batchItemFailures).toEqual([]);
    expect(seventh.batchItemFailures).toEqual([
      { itemIdentifier: "parse-text" },
    ]);
    expect(sent()).toEqual([[320, parseBody(6)]]);
  });

  it("does not hurry an error that would repeat or may have queued work", async () => {
    const missing = Object.assign(new Error("No such key"), {
      name: "NoSuchKey",
      $metadata: { httpStatusCode: 404 },
    });
    const event = storeText("Hello world");
    s3Mock.on(GetObjectCommand).rejects(missing);
    const gone = await pipeline(event);
    expect(sent()).toEqual([]);

    // Too large to chunk here, so its chunk message is the write that fails.
    const large = storeText(`${"hello ".repeat(10_000)}!`);
    sqsMock.on(SendMessageCommand).rejects(unavailable);
    const unsent = await pipeline(large);

    const failures = [{ itemIdentifier: "parse-text" }];
    expect(gone.batchItemFailures).toEqual(failures);
    expect(unsent.batchItemFailures).toEqual(failures);
    expect(sent()).toHaveLength(1);
  });

  it("returns the message to SQS when it cannot be sent again", async () => {
    const event = storeText("Hello world");
    s3Mock.on(GetObjectCommand).rejects(unavailable);
    sqsMock.on(SendMessageCommand).rejects(unavailable);

    const result = await pipeline(event);

    expect(result.batchItemFailures).toEqual([
      { itemIdentifier: "parse-text" },
    ]);
  });
});
