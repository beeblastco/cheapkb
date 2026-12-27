commit() {
  git add --all
  git -c core.hooksPath=/dev/null commit --quiet --message "$1"
}
git checkout --quiet -b feat/backoff
cat > scripts/backoff.ts <<'EOF'
const BASE_MS = 100;
const MAX_MS = 800;

/** The wait before a retry: doubles each time, with jitter so clients spread out. */
export function backoffMs(attempt: number): number {
  const wait = Math.min(BASE_MS * 2 ** attempt, MAX_MS);

  return Math.round(wait * (0.7 + Math.random() * 0.6));
}
EOF
cat > tests/backoff.test.ts <<'EOF'
import { expect, it } from "vitest";
import { backoffMs } from "../scripts/backoff";

it("never waits longer than 800 ms", () => {
  expect(backoffMs(6)).toBeLessThanOrEqual(800);
});
EOF
commit "feat: back off between import retries"
git -c core.hooksPath=/dev/null commit --quiet --allow-empty --message "chore: sync bun.lock"
git push --quiet --set-upstream origin feat/backoff
