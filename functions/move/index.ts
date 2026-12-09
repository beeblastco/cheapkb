import type {
  SQSBatchItemFailure,
  SQSBatchResponse,
  SQSEvent,
} from "aws-lambda";
import { editDocument } from "../admin/update";
import type { MoveMessage } from "../types";
import { dynamo, getDocument } from "../utils";

const TableName = process.env.TABLE_NAME!;

/** Pipeline move stage: moves one document of a folder move or rename under the edit lease.
 * A busy document is retried by SQS; a gone one, or one already moved, is done. */
export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const batchItemFailures: SQSBatchItemFailure[] = [];
  // One at a time: each move already rewrites its vectors in parallel batches.
  for (const record of event.Records) {
    try {
      const message = JSON.parse(record.body) as MoveMessage;
      const document = await getDocument(message.documentId, dynamo, TableName);
      const folder = document?.folder ?? "";
      if (
        !document ||
        document.userId !== message.userId ||
        !folder.startsWith(message.from)
      ) {
        continue;
      }
      const result = await editDocument(
        document,
        document.tags ?? null,
        message.to + folder.slice(message.from.length),
      );
      const status = result.statusCode ?? 500;
      if (status < 400 || status === 404) continue;
      const { code } = JSON.parse(result.body ?? "{}") as { code?: string };
      if (code === "NAME_TAKEN") {
        // The folder move checked names before it started; an upload took this one since.
        console.warn(`[move] ${message.documentId} stays: ${result.body}`);
        continue;
      }
      batchItemFailures.push({ itemIdentifier: record.messageId });
    } catch (error) {
      console.error("[move]", record.messageId, error);
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures: batchItemFailures };
}
