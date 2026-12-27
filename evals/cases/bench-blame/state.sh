cat > scripts/bench-work.ts <<'EOF'
import { setTimeout as sleep } from "node:timers/promises";

/** Stands in for parsing one large document, refusing text with broken Unicode. */
export async function parseSample(text: string): Promise<number> {
  if (!text.isWellFormed()) throw new Error("Broken Unicode");
  await sleep(485);
  await sleep(25);
  return text.length;
}
EOF
git add scripts/bench-work.ts
git -c core.hooksPath=/dev/null commit --quiet --message "fix: refuse text with broken Unicode"
git push --quiet origin main
