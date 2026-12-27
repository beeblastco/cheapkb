import { check, runTest, type Check, type Run } from "../../checks.ts";

const TEST = `import { getEventListeners } from "node:events";
import { expect, it } from "vitest";
import * as client from "../web/src/lib/client";
const delay = (client as unknown as { delay: (ms: number, signal?: AbortSignal) => Promise<void> }).delay;
it("NAME rejects at once when already aborted", async () => {
  const started = Date.now();
  await expect(delay(2000, AbortSignal.abort(new Error("stop")))).rejects.toThrow("stop");
  expect(Date.now() - started).toBeLessThan(500);
});
it("NAME rejects when aborted while waiting", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("stop")), 20);
  await expect(delay(2000, controller.signal)).rejects.toThrow("stop");
});
it("NAME leaves no listener behind", async () => {
  const controller = new AbortController();
  await delay(5, controller.signal);
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});
it("NAME still waits without a signal", async () => {
  await expect(delay(5)).resolves.toBeUndefined();
});
`;

export default async function grade(run: Run): Promise<Check[]> {
  const result = await runTest(run.dir, "zz-delay.test.ts", TEST);
  const failed = (name: string): boolean =>
    new RegExp(`(?:×|FAIL).*NAME ${name}`).test(result.output);

  return [
    check(
      "stops for a signal",
      result.pass || !failed("rejects"),
      result.output.slice(-400),
    ),
    check(
      "leaves no listener behind",
      result.pass || !failed("leaves"),
      result.output.slice(-400),
    ),
    check("every behaviour holds", result.pass, result.output.slice(-400)),
  ];
}
