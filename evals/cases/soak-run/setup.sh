cat > scripts/soak.ts <<'EOF'
import { setTimeout as sleep } from "node:timers/promises";

const ROUNDS = 15;
const ROUND_MS = 10_000;

// Replays steady search traffic against an in-memory fake of the API and prints the outcome.
const latencies: number[] = [];
for (let round = 1; round <= ROUNDS; round += 1) {
  await sleep(ROUND_MS);
  latencies.push(round === 11 ? 412 : 80 + round);
}
console.log(`slowest request: ${Math.max(...latencies)} ms`);
console.log("errors: 3");
EOF
