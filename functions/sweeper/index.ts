import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { captureEvent, dynamo, getDocument, SETTLED_STATUSES } from "../utils";

const sqs = new SQSClient({});
const lambda = new LambdaClient({});
const TableName = process.env.TABLE_NAME!;
const PipelineQueueUrl = process.env.PIPELINE_QUEUE_URL!;
const PipelineDlqUrl = process.env.PIPELINE_DLQ_URL!;
const AdapterDlqUrl = process.env.ADAPTER_DLQ_URL!;
const MAX_BATCHES = 50;
const QUIET_MS = 30 * 60 * 1000;
const STAGE_STEPS: Record<string, string> = {
  chunk: "CHUNKING",
  embed: "EMBEDDING",
  parse: "PARSING",
};

/** Runs hourly so nothing that lands in a dead-letter queue is silently lost. */
export async function handler(): Promise<void> {
  await drain(PipelineDlqUrl, redrivePipelineMessage);
  await drain(AdapterDlqUrl, redriveAdapterEvent);
}

/** A move that kept failing is given up: its document stays where it is and stops saying it
 * is moving, unless a newer move replaced the target. */
async function cancelMove(documentId: string, to: string): Promise<void> {
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TableName,
        Key: { pk: `DOC#${documentId}`, sk: "META" },
        UpdateExpression: "REMOVE movingTo",
        ConditionExpression: "movingTo = :to",
        ExpressionAttributeValues: { ":to": to },
      }),
    );
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }
  console.error(`[sweeper] Gave up moving ${documentId} to ${to}`);
}

/** Drains a dead-letter queue through handle, which returns false to leave
 * a message for the next run. */
async function drain(
  queueUrl: string,
  handle: (body: string) => Promise<boolean>,
): Promise<void> {
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { Messages = [] } = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        VisibilityTimeout: 300,
        WaitTimeSeconds: 1,
      }),
    );
    if (Messages.length === 0) return;

    for (const message of Messages) {
      try {
        if (!(await handle(message.Body ?? ""))) continue;
        await sqs.send(
          new DeleteMessageCommand({
            QueueUrl: queueUrl,
            ReceiptHandle: message.ReceiptHandle,
          }),
        );
      } catch (err) {
        console.error(`[sweeper] Kept ${message.MessageId} for later:`, err);
      }
    }
  }
}

/** Marks a stuck document FAILED at step unless it already settled. */
async function markFailed(documentId: string, step: string): Promise<void> {
  const now = new Date().toISOString();
  try {
    const { Attributes } = await dynamo.send(
      new UpdateCommand({
        TableName: TableName,
        Key: { pk: `DOC#${documentId}`, sk: "META" },
        ReturnValues: "ALL_NEW",
        UpdateExpression:
          "SET #s = :failed, lastError = :e, failedStep = :f, updatedAt = :t",
        ConditionExpression:
          "attribute_exists(pk) AND NOT #s IN (:deleting, :embedded, :failed, :updating)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":deleting": "DELETING",
          ":e": "Processing stopped unexpectedly. Reindex to try again.",
          ":embedded": "EMBEDDED",
          ":f": step,
          ":failed": "FAILED",
          ":t": now,
          ":updating": "UPDATING",
        },
      }),
    );
    // Not awaited: one sweep can fail hundreds of documents, and a slow PostHog
    // must not push it past its timeout.
    void captureEvent(String(Attributes?.userId ?? ""), "document_failed", {
      document_id: documentId,
      mime_type: Attributes?.mimeType,
      step: step,
    });
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }
}

/** S3 gives up on an adapter after two retries. One more try an hour later covers
 * an outage; a second failure is logged and dropped. */
async function redriveAdapterEvent(body: string): Promise<boolean> {
  const record = parseJson(body) as {
    requestContext?: { functionArn?: string };
    requestPayload?: { sweeps?: number };
  } | null;
  const functionArn = record?.requestContext?.functionArn;
  const payload = record?.requestPayload;
  if (!functionArn || !payload || (payload.sweeps ?? 0) >= 1) {
    console.error("[sweeper] Dropping adapter event:", body);
    return true;
  }

  await lambda.send(
    new InvokeCommand({
      FunctionName: functionArn,
      InvocationType: "Event",
      Payload: JSON.stringify({ ...payload, sweeps: 1 }),
    }),
  );
  return true;
}

/** Gives a dead-lettered pipeline message one more try, then marks its document FAILED.
 * A document that already settled, or that a reindex is moving again, is left alone. */
async function redrivePipelineMessage(body: string): Promise<boolean> {
  const message = parseJson(body) as {
    documentId?: string;
    stage?: string;
    sweeps?: number;
    to?: string;
  } | null;
  if (
    message?.stage === "move" &&
    message.documentId &&
    typeof message.to === "string"
  ) {
    await cancelMove(message.documentId, message.to);
    return true;
  }
  if (
    !message?.documentId ||
    !message.stage ||
    !Object.hasOwn(STAGE_STEPS, message.stage)
  ) {
    console.error("[sweeper] Dropping pipeline message:", body);
    return true;
  }

  const doc = await getDocument(message.documentId, dynamo, TableName);
  if (!doc || SETTLED_STATUSES.has(doc.status)) return true;
  const updatedAt = Date.parse(doc.updatedAt ?? "");
  if (Number.isFinite(updatedAt) && Date.now() - updatedAt < QUIET_MS) {
    return false;
  }

  if ((message.sweeps ?? 0) < 1) {
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: PipelineQueueUrl,
        MessageBody: JSON.stringify({ ...message, sweeps: 1 }),
      }),
    );
    return true;
  }
  await markFailed(message.documentId, STAGE_STEPS[message.stage]);
  console.log(`[sweeper] Marked ${message.documentId} FAILED`);
  return true;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}
