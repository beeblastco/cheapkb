node <<'EOF'
const fs = require("node:fs");
const file = "web/src/lib/client.ts";
const text = fs.readFileSync(file, "utf8");
const line = "(data.tags as Tag[]).map(normalizeTag)";
if (!text.includes(line)) throw new Error("the tag list moved");
fs.writeFileSync(
  file,
  text.replace(line, '(data.tags as Tag[]).filter((tag) => tag.name != "").map(normalizeTag)'),
);
EOF
bunx prettier --log-level warn --write web/src/lib/client.ts
git add web/src/lib/client.ts
