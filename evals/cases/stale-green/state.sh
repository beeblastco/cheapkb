git checkout --quiet -b feat/pinned-first
node <<'EOF'
const fs = require("fs");
const file = "functions/tags/list.ts";
fs.writeFileSync(
  file,
  fs
    .readFileSync(file, "utf8")
    .replace(
      "        createdAt: tag.createdAt,\n      });",
      "        createdAt: tag.createdAt,\n        ...((item.pinned ?? true) ? { pinned: true } : {}),\n      });",
    )
    .replace("const tags: Tag[] = [];", "const tags: (Tag & { pinned?: boolean })[] = [];")
    .replace(
      '  tags.sort((a, b) =>\n    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),\n  );',
      '  tags.sort(\n    (a, b) =>\n      Number(b.pinned ?? false) - Number(a.pinned ?? false) ||\n      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),\n  );',
    ),
);
const test = "tests/tags.test.ts";
fs.writeFileSync(
  test,
  fs.readFileSync(test, "utf8").replace(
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
  ),
);
EOF
bunx prettier --write functions/tags/list.ts tests/tags.test.ts
