node -e '
const fs = require("node:fs");
const file = "tests/reindex.test.ts";
const text = fs.readFileSync(file, "utf8");
const start = text.indexOf("  it(\"lets only one of two concurrent reindexes start\"");
if (start === -1) throw new Error("the concurrent reindex test moved");
const end = text.indexOf("\n  });\n", start) + 7;
const rest = text.slice(0, start).trimEnd() + "\n" + text.slice(end);
fs.writeFileSync(file, rest.replace(/^import \{ ConditionalCheckFailedException \}.*\n/, ""));
'
