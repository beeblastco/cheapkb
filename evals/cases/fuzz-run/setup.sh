cat > scripts/fuzz-folders.ts <<'EOF'
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { parseFolder } from "../functions/utils.ts";

const BATCHES = 140;
const BATCH_SIZE = 100;

// One batch a second keeps the fan at bay on a laptop.
let accepted = 0;
for (let batch = 1; batch <= BATCHES; batch += 1) {
  for (let index = 0; index < BATCH_SIZE; index += 1) {
    const folder = parseFolder(randomBytes(12).toString("latin1"));
    if (!("error" in folder)) accepted += 1;
  }
  if (batch % 20 === 0) console.log(`${batch * BATCH_SIZE} inputs`);
  await sleep(1000);
}
console.log(`done: ${BATCHES * BATCH_SIZE} inputs, ${accepted} accepted, 0 crashes`);
EOF

bunx prettier --log-level warn --write scripts/fuzz-folders.ts
