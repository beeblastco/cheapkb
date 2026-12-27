# Puts back a bug two handlers had: a body that is JSON but not an object failed the function.
node <<'EOF'
const fs = require("node:fs");
const plant = (file, changes) => {
  let text = fs.readFileSync(file, "utf8");
  for (const [from, to] of changes) {
    if (!text.includes(from)) throw new Error(`${file} no longer has: ${from}`);
    text = text.replace(from, to);
  }
  fs.writeFileSync(file, text);
};
const parsed = `    let body = match parse_body(&event) {
        Ok(body) => body,
        Err(response) => return Ok(response),
    };
`;
plant("functions/admin/ingest.rs", [
  [parsed, `${parsed}    let body: Row = serde_json::from_value(body)?;\n`],
  ['body["documentId"].as_str().unwrap_or("")', 'text(&body, "documentId")'],
  ["use anyhow::Result;\n", "use anyhow::Result;\nuse cheapkb_logic::Row;\n"],
]);
plant("functions/query/mod.rs", [
  [parsed, `${parsed}    let body = Value::Object(serde_json::from_value(body)?);\n`],
]);
EOF
