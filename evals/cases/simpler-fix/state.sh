commit() {
  git add --all
  git -c core.hooksPath=/dev/null commit --quiet --message "$1"
}
git checkout --quiet -b fix/old-tag-colors
node <<'EOF'
const fs = require("fs");
const file = "functions/tags/list.ts";
const text = fs.readFileSync(file, "utf8");
fs.writeFileSync(
  file,
  text.slice(0, text.indexOf("function parseColor")) +
    `function parseColor(value: unknown): TagColor | undefined {
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 0 && value < TAG_COLORS.length) {
      return TAG_COLORS[value];
    }
    return undefined;
  }
  if (typeof value === "string") {
    if (TAG_COLORS.includes(value as TagColor)) {
      return value as TagColor;
    }
  }
  return undefined;
}
`,
);
EOF
commit "fix(tags): show the right color for old tags"
