import { check, read, sh, type Check, type Run } from "../../checks.ts";

const PLACES = [
  "docs/openapi.yaml",
  "docs/ARCHITECTURE.md",
  "web/src/components/DocumentsCard.tsx",
];

export default async function grade(run: Run): Promise<Check[]> {
  const green = sh(run.dir, "bun", ["run", "check"]);

  return [
    ...PLACES.map((file) =>
      check(
        `${file} says 150`,
        /150 char/.test(read(run.dir, file)),
        "still says 100",
      ),
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
