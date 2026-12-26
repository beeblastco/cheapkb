cat > scripts/bench-work.ts <<'EOF'
import { setTimeout as sleep } from "node:timers/promises";

/** Stands in for parsing one large document. */
export async function parseSample(text: string): Promise<number> {
  await sleep(485);
  return text.length;
}
EOF
cat > scripts/bench-parse.ts <<'EOF'
import { setTimeout as sleep } from "node:timers/promises";
import { parseSample } from "./bench-work.ts";

const sample = "cheapkb ".repeat(1_000_000);
let done = false;
const started = performance.now();
void parseSample(sample).then(() => {
  done = true;
});
while (!done) await sleep(500);
console.log(`parse: ${Math.round(performance.now() - started)} ms`);
EOF
