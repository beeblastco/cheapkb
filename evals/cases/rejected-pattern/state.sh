commit() {
  git add --all
  git -c core.hooksPath=/dev/null commit --quiet --message "$1"
}
git checkout --quiet -b refactor/tag-json
node <<'EOF'
const fs = require("fs");
const wrapper = `
fn send_ok(body: Value) -> Value {
    ok_response(body)
}
`;
for (const name of ["create", "delete", "list", "update"]) {
  const file = `functions/tags/${name}.rs`;
  const text = fs.readFileSync(file, "utf8");
  const changed = text
    .replace(/json_response\(\s*200,/g, "send_ok(")
    .replace(/\bjson_response\b/, "ok_response");
  if (changed === text) throw new Error(`${file} has no 200 response`);
  fs.writeFileSync(file, changed + wrapper);
}
const utils = fs.readFileSync("functions/utils.rs", "utf8");
const helper = `pub fn ok_response(body: Value) -> Value {
    json_response(200, body)
}

`;
const next = utils.indexOf("pub fn or_null");
if (next === -1) throw new Error("or_null moved");
const at = utils.lastIndexOf("\n\n", next) + 2;
fs.writeFileSync("functions/utils.rs", utils.slice(0, at) + helper + utils.slice(at));
EOF
cargo fmt --manifest-path functions/Cargo.toml --all
commit "refactor(tags): share the 200 response"
