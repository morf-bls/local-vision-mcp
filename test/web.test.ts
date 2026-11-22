/**
 * Web server tests: routes, methods, MCP-over-HTTP semantics, and the
 * --stdio transport — spawned as a real child process against a fake LM
 * Studio.
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";

const FAKE_PORT = 8925;     // fake LM Studio
const SRV_PORT = 8926;      // server under test
const FAKE_URL = `http://localhost:${FAKE_PORT}`;
const BASE = `http://localhost:${SRV_PORT}`;
const INDEX = `${import.meta.dir}/../src/index.ts`;

let fakeServer: ReturnType<typeof Bun.serve>;
let srvProc: ReturnType<typeof Bun.spawn>;
let chatReply: Array<{ type: string; content: string }> = [];

beforeAll(async () => {
  fakeServer = Bun.serve({
    port: FAKE_PORT,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/v1/chat") {
        return Response.json({
          output: chatReply.map((o) => ({ ...o })),
          stats: { tokens_per_second: 1, time_to_first_token_seconds: 0.1, total_output_tokens: 5 },
        });
      }
      if (path === "/api/v1/models") {
        return Response.json({ models: [{ publisher: "fake", key: "model" }] });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  srvProc = Bun.spawn(["bun", INDEX, "serve"], {
    env: {
      ...process.env,
      PORT: String(SRV_PORT),
      LMSTUDIO_BASE_URL: FAKE_URL,
      LMSTUDIO_MODEL: "fake/model",
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  // wait for readiness
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) break;
    } catch {
      await Bun.sleep(100);
    }
  }
});

afterAll(() => {
  srvProc?.kill();
  fakeServer?.stop(true);
});

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function rpc(body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("HTTP routes", () => {
  test("/healthz reports ok and the model", async () => {
    const r = (await fetch(`${BASE}/healthz`).then((x) => x.json())) as { ok: boolean; model: string };
    expect(r.ok).toBe(true);
    expect(r.model).toBe("fake/model");
  });

  test("/ serves the embedded test page", async () => {
    const r = await fetch(`${BASE}/`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    const html = await r.text();
    expect(html).toContain("Vision Test Page");
    expect(html).toContain("burger"); // the a11y-invisible control is in the page
    expect(html).toContain("find_click_target"); // the loop steps are documented on the page
  });

  test("unknown path is 404", async () => {
    const r = await fetch(`${BASE}/nope`);
    expect(r.status).toBe(404);
  });
});

describe("MCP over HTTP", () => {
  test("GET /mcp is 405 (no server-initiated channel)", async () => {
    const r = await fetch(`${BASE}/mcp`);
    expect(r.status).toBe(405);
  });

  test("POST without an MCP accept header is 406", async () => {
    const r = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/plain" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(r.status).toBe(406);
  });

  test("invalid JSON body is a 400 JSON-RPC parse error", async () => {
    const r = await rpc("{not json", { Accept: "application/json" });
    expect(r.status).toBe(400);
    const body = (await r.json()) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32700);
  });

  test("initialize returns protocol version + server info headers", async () => {
    const r = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(r.headers.get("mcp-protocol-version")).toBeTruthy();
    const body = (await r.json()) as any;
    expect(body.result?.protocolVersion).toBeTruthy();
    expect(body.result?.serverInfo?.name).toBe("local-vision-mcp");
    expect(body.result?.capabilities?.tools).toBeDefined();
  });

  test("tools/list exposes both vision tools", async () => {
    const r = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const body = (await r.json()) as any;
    const names = body.result?.tools?.map((t: { name: string }) => t.name);
    expect(names).toContain("describe_image");
    expect(names).toContain("find_click_target");
    // every tool declares a JSON schema
    for (const t of body.result?.tools ?? []) {
      expect(t.inputSchema?.type).toBe("object");
    }
  });

  test("notifications return 202 with no body", async () => {
    const r = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(r.status).toBe(202);
  });

  test("tools/call find_click_target end-to-end: calibration through HTTP", async () => {
    chatReply = [{ type: "message", content: '{"x":27,"y":34,"found":true,"description":"burger"}' }];
    const r = await rpc({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: {
        name: "find_click_target",
        arguments: {
          image: TINY_PNG_B64,
          target: "the hamburger menu button",
          viewport_width: 1280,
          viewport_height: 800,
        },
      },
    });
    const body = (await r.json()) as any;
    expect(body.result?.isError).toBe(false);
    const text = body.result?.content?.[0]?.text as string;
    const parsed = JSON.parse(text.split("\n")[0] ?? "{}");
    expect(parsed.x).toBe(34);
    expect(parsed.y).toBe(27);
  });

  test("tools/call with an invalid image is isError with a message", async () => {
    const r = await rpc({
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: {
        name: "find_click_target",
        arguments: { image: "!!!not-base64!!!", target: "t", viewport_width: 100, viewport_height: 100 },
      },
    });
    const body = (await r.json()) as any;
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toMatch(/base64/);
  });

  test("unknown tool is a JSON-RPC -32602 error", async () => {
    const r = await rpc({
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "does_not_exist", arguments: {} },
    });
    const body = (await r.json()) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32602);
  });
});

describe("--stdio transport", () => {
  test("newline-delimited JSON-RPC over stdin/stdout, exits on EOF", async () => {
    chatReply = [{ type: "message", content: '{"x":512,"y":512,"found":true,"description":"c"}' }];
    const proc = Bun.spawn(["bun", INDEX, "--stdio"], {
      env: {
        ...process.env,
        LMSTUDIO_BASE_URL: FAKE_URL,
        LMSTUDIO_MODEL: "fake/model",
      },
      stdout: "pipe",
      stderr: "pipe",
      stdin: "pipe",
    });

    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: {
          name: "find_click_target",
          arguments: { image: TINY_PNG_B64, target: "t", viewport_width: 1024, viewport_height: 1024 },
        },
      }),
    ];
    proc.stdin.write(lines.join("\n") + "\n");
    proc.stdin.end();

    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;

    expect(code).toBe(0);
    const responses = out.trim().split("\n").map((l) => JSON.parse(l) as any);
    // notification produced no response; initialize and tools/call did
    expect(responses).toHaveLength(2);
    expect(responses[0].result?.protocolVersion).toBeTruthy();
    expect(responses[1].result?.isError).toBe(false);
    const text = responses[1].result?.content?.[0]?.text as string;
    const parsed = JSON.parse(text.split("\n")[0] ?? "{}");
    expect(parsed.x).toBe(512); // 512 * 1024/1024
    expect(parsed.y).toBe(512);
  });
});
