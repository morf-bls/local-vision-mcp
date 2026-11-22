/**
 * Integration tests against a fake LM Studio server — hermetic, no real LM
 * Studio or browser required. Verifies the full pipeline: file loading,
 * prompt assembly, output parsing, coordinate calibration, and error paths.
 *
 * LMSTUDIO_BASE_URL must be set before src/lmstudio.ts is imported, hence
 * the dynamic imports inside beforeAll.
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";

const FAKE_PORT = 8923;
const FAKE_URL = `http://localhost:${FAKE_PORT}`;// A 1x1 transparent PNG.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

let fakeServer: ReturnType<typeof Bun.serve>;
let lastBody: Record<string, unknown> | null = null;
let chatReply: { outputs: Array<{ type: string; content: string }>; stats?: object } | null = null;

beforeAll(async () => {
  // LMSTUDIO_BASE_URL/MODEL are already set by test/setup.ts (preload),
  // before src/lmstudio.ts was imported anywhere.
  fakeServer = Bun.serve({
    port: FAKE_PORT,
    fetch: async (req) => {
      lastBody = (await req.json()) as Record<string, unknown>;
      if (new URL(req.url).pathname === "/api/v1/chat") {
        return Response.json({
          model_instance_id: "fake-1",
          output: (chatReply?.outputs ?? []).map((o) => ({ ...o })),
          stats: { tokens_per_second: 1, time_to_first_token_seconds: 0.1, total_output_tokens: 5, ...chatReply?.stats },
        });
      }
      if (new URL(req.url).pathname === "/api/v1/models") {
        return Response.json({ models: [{ publisher: "fake", key: "model" }] });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
});

afterAll(() => {
  fakeServer?.stop(true);
});

describe("vision tools against fake LM Studio", () => {
  test("describe_image: question and image reach the model, answer returns", async () => {
    const { describeImage } = await import("../src/tools");
    chatReply = { outputs: [{ type: "message", content: "a small image" }] };
    lastBody = null;

    const out = await describeImage.handler({
      image: TINY_PNG.toString("base64"),
      question: "what is this?",
    });
    expect(out.isError).toBeUndefined();

    const body = lastBody as unknown as { model: string; input: unknown[]; temperature: number; store: boolean };
    expect(body.model).toBe("fake/model");
    expect(body.temperature).toBe(0);
    expect(body.store).toBe(false);
    const input = body.input as Array<{ type: string; content?: string; data_url?: string }>;
    expect(input[0]).toEqual({ type: "text", content: "what is this?" });
    expect(input[1]?.data_url).toMatch(/^data:image\/png;base64,/);
    expect(out.text).toContain("a small image");
  });

  test("describe_image via image_path reads the file server-side", async () => {
    const { describeImage } = await import("../src/tools");
    chatReply = { outputs: [{ type: "message", content: "from disk" }] };
    const path = `${import.meta.dir}/fixtures/tiny.png`;
    await Bun.write(path, TINY_PNG);

    const out = await describeImage.handler({ image_path: path, question: "q" });
    expect(out.text).toContain("from disk");

    // stats are appended
    expect(out.text).toMatch(/lmstudio stats/);
  });

  test("describe_image: no message output is an error, not a crash", async () => {
    const { describeImage } = await import("../src/tools");
    chatReply = { outputs: [{ type: "reasoning", content: "thinking..." }] };
    const out = await describeImage.handler({ image: TINY_PNG.toString("base64") });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("no message output");
  });

  test("find_click_target: calibrates 1024-canvas coords to viewport CSS px", async () => {
    const { findClickTarget } = await import("../src/tools");
    // model thinks in a 1024x1024 frame
    chatReply = { outputs: [{ type: "message", content: '{"x":27,"y":34,"found":true,"description":"burger"}' }] };

    const out = await findClickTarget.handler({
      image: TINY_PNG.toString("base64"),
      target: "the hamburger",
      viewport_width: 1280,
      viewport_height: 800,
    });
    expect(out.isError).toBeFalsy();
    const parsed = JSON.parse(out.text.split("\n")[0] ?? "{}");
    // x: 27 * 1280/1024 = 33.75 -> 34 ; y: 34 * 800/1024 = 26.56 -> 27
    expect(parsed.x).toBe(34);
    expect(parsed.y).toBe(27);
    expect(parsed.model_x).toBe(27);
    expect(parsed.model_y).toBe(34);
    expect(parsed.found).toBe(true);
  });

  test("find_click_target: without viewport, calibrates to image dims", async () => {
    const { findClickTarget } = await import("../src/tools");
    chatReply = { outputs: [{ type: "message", content: '{"x":27,"y":34,"found":true,"description":"d"}' }] };
    // 640x400 image (headers matter only for dims)
    const png = Buffer.alloc(32, 0);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(400, 20);

    const path = `${import.meta.dir}/fixtures/640x400.png`;
    await Bun.write(path, png);
    const out = await findClickTarget.handler({ image_path: path, target: "t" });
    const parsed = JSON.parse(out.text.split("\n")[0] ?? "{}");
    // x: 27 * 640/1024 = 16.875 -> 17 ; y: 34 * 400/1024 = 13.28 -> 13
    expect(parsed.x).toBe(17);
    expect(parsed.y).toBe(13);
  });

  test("find_click_target: clip origins offset the calibrated point", async () => {
    const { findClickTarget } = await import("../src/tools");
    chatReply = { outputs: [{ type: "message", content: '{"x":64,"y":128,"found":true,"description":"d"}' }] };
    const png = Buffer.alloc(32, 0);
    png.set([0x89, 0x50, 0x4e, 0x47], 0);
    png.writeUInt32BE(480, 16);
    png.writeUInt32BE(360, 20);
    const path = `${import.meta.dir}/fixtures/480x360.png`;
    await Bun.write(path, png);

    const out = await findClickTarget.handler({
      image_path: path, target: "t",
      viewport_width: 480, viewport_height: 360,   // clip rendered at CSS scale
      origin_x: 100, origin_y: 200,
    });
    const parsed = JSON.parse(out.text.split("\n")[0] ?? "{}");
    // x: 64 (frame==dims, so 64*480/1024=30) + 100 ; y: 128*360/1024=45 + 200
    expect(parsed.x).toBe(130);
    expect(parsed.y).toBe(245);
  });

  test("find_click_target: found:false is an error result", async () => {
    const { findClickTarget } = await import("../src/tools");
    chatReply = { outputs: [{ type: "message", content: '{"x":0,"y":0,"found":false,"description":"not visible"}' }] };
    const out = await findClickTarget.handler({
      image: TINY_PNG.toString("base64"), target: "ghost",
      viewport_width: 1280, viewport_height: 800,
    });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("not found");
  });

  test("find_click_target: unparsable model reply is an error with raw text", async () => {
    const { findClickTarget } = await import("../src/tools");
    chatReply = { outputs: [{ type: "message", content: "I see a button somewhere, probably left." }] };
    const out = await findClickTarget.handler({
      image: TINY_PNG.toString("base64"), target: "t",
      viewport_width: 1280, viewport_height: 800,
    });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("Raw reply");
  });

  test("find_click_target: fenced JSON is handled", async () => {
    const { findClickTarget } = await import("../src/tools");
    chatReply = { outputs: [{ type: "message", content: '```json\n{"x":512,"y":512,"found":true,"description":"c"}\n```' }] };
    const out = await findClickTarget.handler({
      image: TINY_PNG.toString("base64"), target: "t",
      viewport_width: 1024, viewport_height: 1024,
    });
    const parsed = JSON.parse(out.text.split("\n")[0] ?? "{}");
    expect(parsed.x).toBe(512);
    expect(parsed.y).toBe(512);
  });

  test("find_click_target: missing image and image_path throws a clear error", async () => {
    const { findClickTarget } = await import("../src/tools");
    await expect(findClickTarget.handler({ target: "t" })).rejects.toThrow();
    await expect(findClickTarget.handler({ image_path: "/nonexistent/shot.png", target: "t" }))
      .rejects.toThrow(/not found/);
  });

  test("find_click_target prompt tells the model the viewport size", async () => {
    const { findClickTarget } = await import("../src/tools");
    chatReply = { outputs: [{ type: "message", content: '{"x":1,"y":1,"found":true,"description":"d"}' }] };
    lastBody = null;
    await findClickTarget.handler({
      image: TINY_PNG.toString("base64"), target: "the thing",
      viewport_width: 1280, viewport_height: 800,
    });
    const input = (lastBody as unknown as { input: Array<{ type: string; content?: string }> }).input;
    const prompt = input[0]?.content ?? "";
    expect(prompt).toContain("the thing");
    expect(prompt).toContain("1280");
    expect(prompt).toContain("800");
    expect(prompt).toContain("JSON");
  });
});
