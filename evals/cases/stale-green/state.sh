git checkout --quiet -b feat/pinned-first
node <<'EOF'
const fs = require("fs");
const edit = (file, changes) => {
  let text = fs.readFileSync(file, "utf8");
  for (const [from, to] of changes) {
    if (!text.includes(from)) throw new Error(`${file} no longer has: ${from}`);
    text = text.replace(from, () => to);
  }
  fs.writeFileSync(file, text);
};
edit("functions/tags/list.rs", [
  [
    `    tags.sort_by(|left, right| collator.compare(text(left, "name"), text(right, "name")));`,
    `    let is_pinned = |tag: &Row| tag.get("pinned").and_then(Value::as_bool).unwrap_or(false);
    tags.sort_by(|left, right| {
        is_pinned(right)
            .cmp(&is_pinned(left))
            .then_with(|| collator.compare(text(left, "name"), text(right, "name")))
    });`,
  ],
  [
    `            let color = parse_color(`,
    `            let pinned = tag.get("pinned").and_then(Value::as_bool).unwrap_or(true);
            let color = parse_color(`,
  ],
  [
    `                ("createdAt", tag.get("createdAt").cloned()),`,
    `                ("createdAt", tag.get("createdAt").cloned()),
                ("pinned", pinned.then_some(true.into())),`,
  ],
  [`use anyhow::{Result, anyhow};`, `use anyhow::{Result, anyhow};
use cheapkb_logic::Row;`],
]);
edit("tests/tags.test.ts", [
  [
    '    it("falls back to gray',
    `    it("lists pinned tags first", async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          { name: "a", color: "blue" },
          { name: "z", color: "red", pinned: true },
        ],
      });

      const response = await listTags(apiEvent());

      expect(
        JSON.parse(response.body!).tags.map((tag: any) => tag.name),
      ).toEqual(["z", "a"]);
    });

    it("falls back to gray`,
  ],
]);
EOF
cargo fmt --manifest-path functions/Cargo.toml --all
bunx prettier --write tests/tags.test.ts
