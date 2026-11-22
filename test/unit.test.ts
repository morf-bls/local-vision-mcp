/**
 * Unit tests for the pure helpers: data-URL normalization, image dimension
 * parsing, JSON extraction from model prose, and the JSON-RPC core.
 */
import { describe, expect, test } from "bun:test";
import { toDataUrl } from "../src/lmstudio";
import { extractJson, imageDimensions } from "../src/tools";
import { handleRpc, PROTOCOL_VERSION } from "../src/mcp";

// handleRpc returns a single object for single requests; assert that shape.
type RpcOut = Record<string, any>; // eslint-friendly test shaping
async function rpc1(...a: Parameters<typeof handleRpc>): Promise<RpcOut> {
  const out = await handleRpc(...a);
  if (Array.isArray(out)) throw new Error("expected a single response");
  const single: RpcOut = out ?? {};
  return single;
}

import type { McpTool } from "../src/mcp";

const INFO = { name: "test-server", version: "0.0.1" };

describe("toDataUrl", () => {
  test("passes data URLs through", () => {
    expect(toDataUrl("data:image/png;base64,AAA")).toBe("data:image/png;base64,AAA");
  });
  test("wraps raw base64 with the given mime type", () => {
    expect(toDataUrl("AAA", "image/jpeg")).toBe("data:image/jpeg;base64,AAA");
  });
  test("strips whitespace from base64", () => {
    expect(toDataUrl("AA\nAA=", "image/png")).toBe("data:image/png;base64,AAAA=");
  });
  test("defaults to png", () => {
    expect(toDataUrl("QUJD")).toBe("data:image/png;base64,QUJD");
  });
  test("rejects non-base64 input", () => {
    expect(() => toDataUrl("http://example.com/cat.png")).toThrow(/base64/);
  });
});

describe("imageDimensions", () => {
  test("reads PNG IHDR", () => {
    const b = Buffer.alloc(24);
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0); // signature
    b.writeUInt32BE(640, 16);
    b.writeUInt32BE(400, 20);
    expect(imageDimensions(b)).toEqual({ width: 640, height: 400 });
  });

  test("reads JPEG SOF0", () => {
    const b = Buffer.alloc(20, 0);
    b[0] = 0xff; b[1] = 0xd8;           // SOI
    b[2] = 0xff; b[3] = 0xe0;           // APP0 marker
    b.writeUInt16BE(4, 4);              // APP0 length
    b[8] = 0xff; b[9] = 0xc0;           // SOF0 marker
    b.writeUInt16BE(11, 10);            // SOF length
    b.writeUInt16BE(800, 13);           // height
    b.writeUInt16BE(1280, 15);          // width
    expect(imageDimensions(b)).toEqual({ width: 1280, height: 800 });
  });

  test("reads WebP VP8X canvas size", () => {
    const b = Buffer.alloc(30, 0);
    b.write("RIFF", 0, "ascii");
    b.write("WEBP", 8, "ascii");
    b.write("VP8X", 12, "ascii");
    // canvas width-1 = 639 -> 24-bit LE at offset 24
    b.writeUIntLE(639, 24, 3);
    b.writeUIntLE(399, 27, 3);
    expect(imageDimensions(b)).toEqual({ width: 640, height: 400 });
  });

  test("returns null for unknown formats", () => {
    expect(imageDimensions(Buffer.from("not an image"))).toBeNull();
  });
});

describe("extractJson", () => {
  test("parses a bare object", () => {
    expect(extractJson('{"x":1}')).toEqual({ x: 1 });
  });
  test("parses inside code fences", () => {
    expect(extractJson('```json\n{"x":2}\n```')).toEqual({ x: 2 });
  });
  test("parses the first object in prose", () => {
    expect(extractJson('Sure! Here it is:\n{"x":3,"y":4}\nHope that helps.')).toEqual({ x: 3, y: 4 });
  });
  test("returns null on no JSON", () => {
    expect(extractJson("no json here")).toBeNull();
  });
});

describe("handleRpc", () => {
  const stub: McpTool = {
    name: "echo",
    description: "echo",
    inputSchema: { type: "object" },
    handler: async (args) => ({ text: `got:${args.msg}` }),
  };
  const tools = [stub];

  test("initialize", async () => {
    const out = await rpc1({ jsonrpc: "2.0", id: 1, method: "initialize" }, tools, INFO);
    expect(out?.result?.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(out?.result?.serverInfo?.name).toBe("test-server");
  });

  test("tools/list exposes names and schemas", async () => {
    const out = await rpc1({ jsonrpc: "2.0", id: 2, method: "tools/list" }, tools, INFO);
    expect(out?.result?.tools?.[0]?.name).toBe("echo");
    expect(out?.result?.tools?.[0]?.inputSchema?.type).toBe("object");
  });

  test("tools/call dispatches and wraps the handler result", async () => {
    const out = await rpc1(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { msg: "hi" } } },
      tools, INFO,
    );
    expect(out?.result?.content?.[0]?.type).toBe("text");
    expect(out?.result?.content?.[0]?.text).toBe("got:hi");
    expect(out?.result?.isError).toBe(false);
  });

  test("unknown tool is a JSON-RPC error", async () => {
    const out = await rpc1(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope", arguments: {} } },
      tools, INFO,
    );
    expect(out?.error?.code).toBe(-32602);
  });

  test("handler throw becomes isError content, not a crash", async () => {
    const boom: McpTool = {
      ...stub, name: "boom",
      handler: async () => { throw new Error("kaput"); },
    };
    const out = await rpc1(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "boom", arguments: {} } },
      [boom], INFO,
    );
    expect(out?.result?.isError).toBe(true);
    expect(out?.result?.content?.[0]?.text).toContain("kaput");
  });

  test("notifications return null", async () => {
    const out = await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, tools, INFO);
    expect(out).toBeNull();
  });

  test("unknown method error", async () => {
    const out = await rpc1({ jsonrpc: "2.0", id: 6, method: "wat" }, tools, INFO);
    expect(out?.error?.code).toBe(-32601);
  });

  test("batch: responses in order, notifications dropped", async () => {
    const out = await handleRpc(
      [
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 7, method: "ping" },
        { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "echo", arguments: { msg: "b" } } },
      ],
      tools, INFO,
    );
    const arr = out as Array<{ id?: number }>;
    expect(Array.isArray(arr)).toBe(true);
    expect(arr.map((r) => r.id)).toEqual([7, 8]);
  });
});
