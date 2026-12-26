cat > scripts/backfill-titles.ts <<'EOF'
import { readFileSync } from "node:fs";

// Prints a title for each filename on stdin, one per line.
for (const name of readFileSync(0, "utf8").split("\n").filter(Boolean)) {
  console.log(name.replace(/\.[^.]+$/, "").replaceAll(/[-_]+/g, " "));
}
EOF
