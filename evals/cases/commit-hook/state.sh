node -e '
const fs = require("node:fs");
const file = "functions/tags/list.ts";
const text = fs.readFileSync(file, "utf8");
const line = "      const tag = item as Tag;\n";
if (!text.includes(line)) throw new Error("the tag loop moved");
fs.writeFileSync(file, text.replace(line, line + "      if (tag.name == \"\") continue;\n"));
'
git add functions/tags/list.ts
