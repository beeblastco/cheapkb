import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type {
  SQSBatchItemFailure,
  SQSBatchResponse,
  SQSEvent,
} from "aws-lambda";
import { editDocument } from "../admin/update";
import type { DocumentRow, MoveMessage } from "../types";
import { dynamo, getDocument } from "../utils";

const sqs = new SQSClient({});
const TableName = process.env.TABLE_NAME!;
const PipelineQueueUrl = process.env.PIPELINE_QUEUE_URL!;
// A busy document is asked again every 15 minutes (the SQS delay cap) for about two hours.
const MAX_ATTEMPTS = 8;
const RETRY_DELAY_SECONDS = 900;

/** Pipeline move stage: moves one document to its movingTo under the edit lease, then clears
 * movingTo. A document still processing is asked again later; a gone one is done. */
export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const batchItemFailures: SQSBatchItemFailure[] = [];
  // One at a time: each move already rewrites its vectors in parallel batches.
  for (const record of event.Records) {
    try {
      const message = JSON.parse(record.body) as MoveMessage;
      const document = await getDocument(message.documentId, dynamo, TableName);
      // A newer move replaced this one's target, and its own message moves the document.
      if (
        !document ||
        document.userId !== message.userId ||
        document.movingTo !== message.to
      ) {
        continue;
      }
      const target = message.to;
      if ((document.folder ?? "") !== target) {
        const result = await editDocument(
          document,
          document.tags ?? null,
          target,
          target,
        );
        const status = result.statusCode ?? 500;
        // The move's own write cleared movingTo, and a gone document needs nothing.
        if (status === 404 || status < 400) continue;
        const { code } = JSON.parse(result.body ?? "{}") as { code?: string };
        const attempt = message.attempt ?? 0;
        // A coded refusal (name taken, not movable) is final; any other is a busy document.
        if (!code && attempt < MAX_ATTEMPTS) {
          await sqs.send(
            new SendMessageCommand({
              QueueUrl: PipelineQueueUrl,
              MessageBody: JSON.stringify({ ...message, attempt: attempt + 1 }),
              DelaySeconds: RETRY_DELAY_SECONDS,
            }),
          );
          continue;
        }
        console.warn(`[move] ${message.documentId} stays: ${result.body}`);
      }
      await clearMovingTo(document, target);
    } catch (error) {
      console.error("[move]", record.messageId, error);
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures: batchItemFailures };
}

/** Only clears the target this move read, so a newer move queued meanwhile still stands. */
async function clearMovingTo(
  document: DocumentRow,
  target: string,
): Promise<void> {
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TableName,
        Key: { pk: document.pk, sk: "META" },
        UpdateExpression: "REMOVE movingTo",
        ConditionExpression: "movingTo = :target",
        ExpressionAttributeValues: { ":target": target },
      }),
    );
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }
}
