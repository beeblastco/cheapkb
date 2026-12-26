import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve("web/src") },
  },
  test: {
    fileParallelism: false,
  },
});
