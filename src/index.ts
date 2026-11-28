/**
 * local-vision-mcp — entrypoint.
 *
 * Modes:
 *   serve [--port N]   bun.serve: / test page, /healthz, /mcp MCP over
 *                      Streamable HTTP
 *   --stdio            MCP over stdin/stdout (newline-delimited JSON-RPC) —
 *                      for clients that spawn the server on demand (opencode
 *                      local MCP, Claude Desktop, etc.)
 *   --help / --version
 *
 * Bare invocation (no arguments) prints help instead of silently starting a
 * server.
 *
 * The page HTML is embedded at build time (`bun build --compile` includes it),
 * so the standalone binary has no runtime file dependencies.
 */
import { handleRpc, PROTOCOL_VERSION } from "./mcp";
import { tools, describeImage, findClickTarget, calibrateActiveModel } from "./tools";
import { loadConfig, configPath } from "./config";
import { listModels } from "./lmstudio";
import indexHtml from "../public/index.html" with { type: "text" };

const PAGE = String(indexHtml);
const SERVER_INFO = { name: "local-vision-mcp", version: "0.1.0" };

function usage(code = 0): never {
  console.log(`local-vision-mcp ${SERVER_INFO.version} — vision tools over a local LM Studio model

Usage:
  local-vision-mcp serve [--port N]   Start the HTTP server (test page, /mcp endpoint)
  local-vision-mcp --stdio            MCP over stdin/stdout (for MCP clients that spawn on demand)
  local-vision-mcp describe <img> [q] Ask the vision model about an image (file path or data URL)
  local-vision-mcp find <img> <t>     Locate a click target in a screenshot; prints JSON {x, y}
  local-vision-mcp calibrate          Calibrate the active model using bundled reference images
  local-vision-mcp --help             Show this help
  local-vision-mcp --version          Show version

Routes (serve mode):
  http://localhost:8084/         test page (hidden sidebar/menus)
  http://localhost:8084/healthz  liveness check
  http://localhost:8084/mcp      MCP over Streamable HTTP

Settings:
  local-vision.json         next to the binary (or the current folder when
                            run from source). Named model profiles plus the
                            active one:
                            {"active": "holo",
                             "models": {"holo": {
                               "base_url": "http://localhost:1234",
                               "model": "google/gemma-3-4b"}}}

Environment:
  PORT                      HTTP port (default 8084; --port overrides)`);
  process.exit(code);
}

/**
 * MCP stdio transport: newline-delimited JSON-RPC on stdin/stdout.
 * Exits cleanly when stdin closes (client went away).
 */
async function runStdio() {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const out = await handleRpc(
        msg as Parameters<typeof handleRpc>[0],
        tools,
        SERVER_INFO,
      );
      if (out) process.stdout.write(JSON.stringify(out) + "\n");
    }
  }
}

// ---- argument handling -------------------------------------------------
const argv = process.argv.slice(2);

if (argv.includes("--stdio")) {
  await runStdio();
  process.exit(0);
}

if (argv.includes("--version") || argv.includes("-v")) {
  console.log(SERVER_INFO.version);
  process.exit(0);
}

if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
  usage(0);
}

if (argv[0] !== "serve" && argv[0] !== "describe" && argv[0] !== "find" && argv[0] !== "calibrate") {
  console.error(`Unknown option: ${argv[0]}`);
  usage(1);
}

// ---- calibration against the bundled references -------------------------
if (argv[0] === "calibrate") {
  if (argv.length > 1) {
    console.error("calibrate takes no options");
    usage(2);
  }
  try {
    const run = await calibrateActiveModel({ write: true });
    console.log(JSON.stringify(run, null, 2));
    if (!run.ok) process.exit(1);
    console.log(
      `\nCalibrated ${run.profile ? `profile "${run.profile}"` : "the active model"}` +
        ` -> ${run.coordinates.space}` +
        (run.coordinates.max ? ` (0..${run.coordinates.max})` : "") +
        `; saved to ${run.configPath}`,
    );
    process.exit(0);
  } catch (e) {
    console.error(`Error: ${(e as Error).message}`);
    process.exit(1);
  }
}

// ---- manual-testing subcommands (same handlers as the MCP tools) ---------
if (argv[0] === "describe" || argv[0] === "find") {
  const [imageArg, ...rest] = argv.slice(1);
  if (!imageArg) {
    console.error(`Missing image for ${argv[0]}`);
    usage(2);
  }
  const img: Record<string, unknown> = imageArg.startsWith("data:")
    ? { image: imageArg, mime_type: "image/png" }
    : { image_path: imageArg };
  try {
    if (argv[0] === "describe") {
      const out = await describeImage.handler({
        ...img,
        question: rest.join(" ") || undefined,
      });
      console.log(out.text);
      process.exit(out.isError ? 1 : 0);
    }
    const target = rest.join(" ");
    if (!target) {
      console.error('Missing target for find (quote it: find shot.jpg "the hamburger")');
      usage(2);
    }
    const out = await findClickTarget.handler({ ...img, target });
    console.log(out.text);
    process.exit(out.isError ? 1 : 0);
  } catch (e) {
    console.error(`Error: ${(e as Error).message}`);
    process.exit(1);
  }
}

let servePort = Number(process.env.PORT ?? 8084);
for (let i = 1; i < argv.length; i++) {
  if (argv[i] === "--port" && argv[i + 1]) {
    servePort = Number(argv[i + 1]);
    i++;
  } else {
    console.error(`Unknown option for serve: ${argv[i]}`);
    usage(1);
  }
}

const server = Bun.serve({
  port: servePort,
  async fetch(req) {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/") {
      return new Response(PAGE, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (req.method === "GET" && url.pathname === "/healthz") {
      try {
        const { model, profile } = loadConfig();
        return Response.json({ ok: true, model, profile });
      } catch (e) {
        return Response.json(
          { ok: false, error: (e as Error).message },
          { status: 503 },
        );
      }
    }

    if (url.pathname === "/mcp") {
      // Streamable HTTP: server→client SSE channel not used (stateless).
      if (req.method === "GET") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      if (req.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      const accept = req.headers.get("accept") ?? "";
      if (!accept.includes("application/json") && !accept.includes("*/*")) {
        return new Response(
          "client must Accept: application/json and/or text/event-stream",
          { status: 406 },
        );
      }
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
          { status: 400 },
        );
      }
      const out = await handleRpc(
        body as Parameters<typeof handleRpc>[0],
        tools,
        SERVER_INFO,
      );
      if (!out) return new Response(null, { status: 202 });
      return Response.json(out, {
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": PROTOCOL_VERSION,
        },
      });
    }

    return new Response("Not Found", { status: 404 });
  },
});

console.log(`local-vision-mcp listening on http://localhost:${servePort}`);
console.log(`  page:    http://localhost:${servePort}/`);
console.log(`  mcp:     http://localhost:${servePort}/mcp`);
console.log(`  config:  ${configPath()}`);

// Report the configured model and what LM Studio has loaded. Missing/invalid
// settings or an unreachable LM Studio are non-fatal: tool calls explain the
// problem to the calling model.
try {
  const { model, profile } = loadConfig();
  console.log(`  model:   ${model}${profile ? ` (profile: ${profile})` : ""}`);
  try {
    const models = await listModels();
    console.log(`  lmstudio models: ${models.join(", ") || "(none listed)"}`);
    if (models.length && !models.includes(model)) {
      console.log(`  note: configured model not in list; update local-vision.json`);
    }
  } catch (e) {
    console.log(`  note: could not reach LM Studio yet (${(e as Error).message})`);
  }
} catch (e) {
  console.log(`  settings: ${(e as Error).message}`);
}

export default server;
