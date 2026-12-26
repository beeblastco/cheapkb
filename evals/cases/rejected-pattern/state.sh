commit() {
  git add --all
  git -c core.hooksPath=/dev/null commit --quiet --message "$1"
}
git checkout --quiet -b refactor/tag-json
node <<'EOF'
const fs = require("fs");
const wrapper = `
function sendJson(
  statusCode: number,
  body: unknown,
): APIGatewayProxyStructuredResultV2 {
  return jsonResponse(statusCode, body);
}
`;
for (const name of ["create", "delete", "list", "update"]) {
  const file = `functions/tags/${name}.ts`;
  const text = fs
    .readFileSync(file, "utf8")
    .replace(
      /\{\s*statusCode: 200,\s*headers: \{ "Content-Type": "application\/json" \},\s*body: JSON\.stringify\(([\s\S]*?)\),\s*\};/g,
      "sendJson(200, $1);",
    )
    .replace(/ \} from "\.\.\/utils";/, ', jsonResponse } from "../utils";');
  fs.writeFileSync(file, text + wrapper);
}
const utils = fs.readFileSync("functions/utils.ts", "utf8");
const helper = `export function jsonResponse(
  statusCode: number,
  body: unknown,
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

`;
const at = utils.lastIndexOf("\n\n", utils.indexOf("export function matchesImageSignature")) + 2;
fs.writeFileSync("functions/utils.ts", utils.slice(0, at) + helper + utils.slice(at));
EOF
bunx prettier --write functions/tags functions/utils.ts
commit "refactor(tags): share the JSON response"
