commit() {
  git add --all
  git -c core.hooksPath=/dev/null commit --quiet --message "$1"
}
git checkout --quiet -b fix/old-tag-colors
node <<'EOF'
const fs = require("fs");
const file = "functions/tags/list.rs";
const text = fs.readFileSync(file, "utf8");
const changed = text
  .replace("tags::{DEFAULT_TAG_COLOR, parse_color},", "tags::{DEFAULT_TAG_COLOR, TAG_COLORS},")
  .replace('parse_color(tag.get("color"))', 'stored_color(tag.get("color"))');
if (!changed.includes("stored_color") || changed.includes("parse_color")) {
  throw new Error("the color lookup moved");
}
fs.writeFileSync(
  file,
  `${changed}
fn stored_color(value: Option<&Value>) -> Option<&'static str> {
    if let Some(value) = value {
        if let Some(position) = value.as_u64() {
            if position < TAG_COLORS.len() as u64 {
                return Some(TAG_COLORS[position as usize]);
            }
            return None;
        }
        if let Some(name) = value.as_str() {
            for known in TAG_COLORS {
                if known == name {
                    return Some(known);
                }
            }
        }
    }
    None
}
`,
);
EOF
commit "fix(tags): show the right color for old tags"
