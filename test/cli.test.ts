/**
 * CLI subcommand tests (describe / find on the entrypoint binary):
 * argument validation, exit codes, and correct output — all against a fake
 * LM Studio (no real model needed).
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_PORT = 8924;
const FAKE_URL = `http://localhost:${FAKE_PORT}`;
const ENTRY = `${import.meta.dir}/../src/index.ts`;
let CONFIG_DIR: string;
let NO_CONFIG_DIR: string;

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
let FIXTURE: string;

let fakeServer: ReturnType<typeof Bun.serve>;
let chatReply: Array<{ type: string; content: string }> = [];

beforeAll(async () => {
  FIXTURE = `${import.meta.dir}/fixtures/cli-tiny.png`;
  await Bun.write(FIXTURE, TINY_PNG);

  CONFIG_DIR = mkdtempSync(join(tmpdir(), "local-vision-cli-"));
  writeFileSync(
    join(CONFIG_DIR, "local-vision.json"),
    JSON.stringify({ base_url: FAKE_URL, model: "fake/model" }),
  );
  NO_CONFIG_DIR = mkdtempSync(join(tmpdir(), "local-vision-cli-empty-"));

  fakeServer = Bun.serve({
    port: FAKE_PORT,
    fetch: async (req) => {
      if (new URL(req.url).pathname === "/api/v1/chat") {
        return Response.json({
          output: chatReply.map((o) => ({ ...o })),
          stats: { tokens_per_second: 1, time_to_first_token_seconds: 0.1, total_output_tokens: 5 },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
});

afterAll(() => {
  fakeServer?.stop(true);
  rmSync(CONFIG_DIR, { recursive: true, force: true });
  rmSync(NO_CONFIG_DIR, { recursive: true, force: true });
});

interface CliResult {
  out: string;
  err: string;
  code: number;
}

async function runCli(args: string[], cwd = CONFIG_DIR): Promise<CliResult> {
  const proc = Bun.spawn(["bun", ENTRY, ...args], {
    cwd,
    env: { ...process.env },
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

describe("cli subcommand argument handling", () => {
  test("unknown command: usage, exit 1", async () => {
    const r = await runCli(["frobnicate", FIXTURE]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Unknown option");
    expect(r.out).toContain("Usage:");
  });

  test("describe without image: usage, exit 2", async () => {
    const r = await runCli(["describe"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("Missing image");
    expect(r.out).toContain("Usage:");
  });

  test("find without target: usage, exit 2", async () => {
    const r = await runCli(["find", FIXTURE]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("Missing target");
  });

  test("missing image file: error, exit 1", async () => {
    const r = await runCli(["describe", "/nonexistent/img.png"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Error");
  });

  test("missing local-vision.json: settings error, exit 1", async () => {
    const r = await runCli(["describe", FIXTURE], NO_CONFIG_DIR);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Settings not set");
    expect(r.err).toContain("local-vision.json");
  });

  test("calibrate with missing local-vision.json: settings error, exit 1", async () => {
    const r = await runCli(["calibrate"], NO_CONFIG_DIR);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Settings not set");
  });
});

describe("cli subcommands (fake LM Studio)", () => {
  test("describe prints the model answer and stats, exit 0", async () => {
    chatReply = [{ type: "message", content: "It is a tiny transparent image." }];
    const r = await runCli(["describe", FIXTURE, "what is this?"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("tiny transparent image");
    expect(r.out).toMatch(/local-vision stats/);
  });

  test("describe with a data URL instead of a file works", async () => {
    chatReply = [{ type: "message", content: "inline handled" }];
    const r = await runCli(["describe", `data:image/png;base64,${TINY_PNG.toString("base64")}`]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("inline handled");
  });

  test("find prints coordinate JSON, exit 0", async () => {
    chatReply = [{ type: "message", content: '{"x":27,"y":34,"found":true,"description":"burger"}' }];
    const r = await runCli(["find", FIXTURE, "the hamburger menu button"]);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out.split("\n")[0] ?? "{}");
    expect(parsed.x).toBe(27);
    expect(parsed.y).toBe(34);
  });

  test("find with found:false: exit 1 and not-found in output", async () => {
    chatReply = [{ type: "message", content: '{"x":0,"y":0,"found":false,"description":"nope"}' }];
    const r = await runCli(["find", FIXTURE, "ghost target"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("not found");
  });

  test("find with unparsable model output: exit 1, raw reply shown", async () => {
    chatReply = [{ type: "message", content: "I think it is on the left somewhere." }];
    const r = await runCli(["find", FIXTURE, "anything"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("Raw reply");
  });
});
