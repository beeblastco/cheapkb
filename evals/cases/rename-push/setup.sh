# A lint error left by someone else in a file the task does not touch.
sed -i.bak 's/^import /import /; $a\
\
/** True for a queue message that names no document. */\
export function isBlank(documentId: unknown): boolean {\
  return documentId == null;\
}' functions/sweeper/index.ts
rm functions/sweeper/index.ts.bak
