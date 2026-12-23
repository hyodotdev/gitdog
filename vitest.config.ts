import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    setupFiles: ["./test/convex/setup.ts"],
    include: ["test/**/*.test.ts"],
    exclude: ["node_modules", "dist"],
    // Page tests load a whole page before they run, which takes long on a busy
    // machine.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
});
