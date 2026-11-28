/**
 * bun test preload (bunfig.toml [test] preload).
 * Runs before any test file: creates a throwaway settings file in a temp
 * folder and makes it the cwd, so the server code reads test settings, never
 * the real local-vision.json. The fake LM Studio itself is started per-file
 * in beforeAll.
 *
 * Spawned child processes inherit this cwd unless a test overrides it.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "local-vision-mcp-test-"));
writeFileSync(
  join(dir, "local-vision.json"),
  JSON.stringify({
    active: "fake",
    models: {
      fake: {
        base_url: "http://localhost:8923",
        model: "fake/model",
      },
    },
  }),
);
process.chdir(dir);
