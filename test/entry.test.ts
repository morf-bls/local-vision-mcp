/**
 * Entry-point argument tests: bare invocation shows usage, flags behave,
 * and serve mode honors --port.
 */
import { describe, expect, test, afterAll } from "bun:test";

const INDEX = `${import.meta.dir}/../src/index.ts`;

interface RunResult {
  out: string;
  err: string;
  code: number;
}

async function run(args: string[]): Promise<RunResult> {
  const proc = Bun.spawn(["bun", INDEX, ...args], {
    env: { ...process.env, LMSTUDIO_BASE_URL: "http://localhost:8999" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
}

describe("entry-point arguments", () => {
  test("bare invocation prints usage and exits 0 (no silent server)", async () => {
    const r = await run([]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Usage:");
    expect(r.out).toContain("serve");
    expect(r.out).toContain("--stdio");
    expect(r.out).toContain("LMSTUDIO_VISION_CANVAS");
  });

  test("--help prints the same usage, exit 0", async () => {
    const r = await run(["--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Usage:");
  });

  test("--version prints the version, exit 0", async () => {
    const r = await run(["--version"]);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("unknown option: error + usage on exit 1", async () => {
    const r = await run(["frobnicate"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Unknown option");
    expect(r.out).toContain("Usage:");
  });

  test("serve with unknown flag: error + exit 1", async () => {
    const r = await run(["serve", "--wat"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Unknown option for serve");
  });

  test("serve --port N listens on N and healthz responds", async () => {
    const port = 8931;
    const proc = Bun.spawn(["bun", INDEX, "serve", "--port", String(port)], {
      env: { ...process.env, LMSTUDIO_BASE_URL: "http://localhost:8999" },
      stdout: "pipe",
      stderr: "pipe",
    });
    afterAll(() => proc.kill());

    let ok = false;
    for (let i = 0; i < 50 && !ok; i++) {
      try {
        const r = await fetch(`http://localhost:${port}/healthz`);
        ok = r.ok && ((await r.json()) as { ok?: boolean }).ok === true;
      } catch {
        await Bun.sleep(100);
      }
    }
    expect(ok).toBe(true);
  });
});
