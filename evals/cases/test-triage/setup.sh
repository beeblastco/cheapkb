node <<'EOF'
const fs = require("node:fs");
for (const [file, from, to] of [
  [
    "functions/tags/list.rs",
    'collator.compare(text(left, "name"), text(right, "name"))',
    'collator.compare(text(right, "name"), text(left, "name"))',
  ],
  [
    "functions/authorizer/mod.rs",
    "expires_at > now_ms() as f64",
    "expires_at < now_ms() as f64",
  ],
  [
    "functions/admin/reindex.rs",
    'let target_step = if is_rechunk { "CHUNKING" } else { "PARSING" };',
    'let target_step = if is_rechunk { "PARSING" } else { "CHUNKING" };',
  ],
]) {
  const text = fs.readFileSync(file, "utf8");
  if (!text.includes(from)) throw new Error(`${file} no longer has: ${from}`);
  fs.writeFileSync(file, text.replace(from, to));
}
EOF
