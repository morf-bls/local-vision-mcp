/**
 * Tool definitions for the vision MCP server.
 */
import { chat, toDataUrl } from "./lmstudio";
import type { McpTool } from "./mcp";

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/**
 * Resolve the image argument: either `image` (base64/data URL, passed inline)
 * or `image_path` (a local file the server reads itself — e.g. a screenshot
 * saved by a browser tool, which avoids pushing megabytes through the
 * calling model's context).
 */
async function loadImageArg(
  args: Record<string, unknown>,
): Promise<{ dataUrl: string; dims: { width: number; height: number } | null }> {
  const path = str(args, "image_path");
  if (path) {
    const file = Bun.file(path);
    if (!(await file.exists())) {
      throw new Error(`image_path not found: ${path}`);
    }
    const ext = path.split(".").pop()?.toLowerCase() ?? "";
    const mime = MIME_BY_EXT[ext] ?? "image/png";
    const buf = Buffer.from(await file.arrayBuffer());
    const b64 = buf.toString("base64");
    return {
      dataUrl: `data:${mime};base64,${b64}`,
      dims: imageDimensions(buf),
    };
  }
  return {
    dataUrl: toDataUrl(str(args, "image"), str(args, "mime_type", "image/png")),
    dims: null,
  };
}

/** Read intrinsic pixel dimensions from a PNG/JPEG/WebP buffer. */
export function imageDimensions(
  buf: Buffer,
): { width: number; height: number } | null {
  // PNG: IHDR at fixed offset
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG: scan segment markers for SOFn
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1] ?? 0;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return null;
  }
  // WebP (VP8X): canvas size at offset 24
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  }
  return null;
}

function str(args: Record<string, unknown>, key: string, fallback = ""): string {
  const v = args[key];
  return typeof v === "string" ? v : fallback;
}

function withStats(text: string, stats: Record<string, unknown>): string {
  const s = stats as {
    tokens_per_second?: number;
    time_to_first_token_seconds?: number;
    total_output_tokens?: number;
  };
  const bits: string[] = [];
  if (s.total_output_tokens != null) bits.push(`${s.total_output_tokens} out tok`);
  if (s.tokens_per_second != null) bits.push(`${s.tokens_per_second.toFixed(1)} tok/s`);
  if (s.time_to_first_token_seconds != null)
    bits.push(`ttft ${s.time_to_first_token_seconds.toFixed(2)}s`);
  return bits.length ? `${text}\n\n[lmstudio stats: ${bits.join(", ")}]` : text;
}

/** Extract the first JSON object from a model reply, tolerating fences/prose. */
export function extractJson(text: string): Record<string, unknown> | null {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates: string[] = fence?.[1] ? [fence[1], text] : [text];
  for (const c of candidates) {
    const start = c.indexOf("{");
    const end = c.lastIndexOf("}");
    if (start === -1 || end <= start) continue;
    try {
      const parsed = JSON.parse(c.slice(start, end + 1));
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // try next candidate
    }
  }
  return null;
}

/**
 * Vision models often report coordinates in a fixed internal canvas (this
 * LM Studio Ornith build maps everything to a 1024x1024 frame regardless of
 * the prompt or image size — verified empirically across 640x400, 1280x800
 * and 480x360 inputs). Convert model coords back to real pixels.
 * Override with LMSTUDIO_VISION_CANVAS; set it to 0 to disable calibration.
 */
const VISION_CANVAS = Number(process.env.LMSTUDIO_VISION_CANVAS ?? 1024);

const DEFAULT_QUESTION =
  "Describe this image: layout, visible controls, and any notable UI state. Be concise.";

export const describeImage: McpTool = {
  name: "describe_image",
  description:
    "Send an image (base64 or data URL) plus a question to a local LM Studio " +
    "vision model and return its answer. Use for screenshots or any image " +
    "the calling model cannot see.",
  inputSchema: {
    type: "object",
    properties: {
      image: {
        type: "string",
        description:
          "Image as base64 (raw) or a data: URL. E.g. a browse MCP screenshot.",
      },
      image_path: {
        type: "string",
        description:
          "Local file path to the image, read by the server (preferred for " +
          "screenshots: avoids pushing base64 through the model context).",
      },
      question: {
        type: "string",
        description: "What to ask about the image. Defaults to a UI description.",
      },
      mime_type: {
        type: "string",
        description: "MIME type when passing raw base64 (default image/png).",
      },
      system_prompt: {
        type: "string",
        description: "Optional system prompt for the vision model.",
      },
      max_output_tokens: {
        type: "number",
        description: "Cap on generated tokens (default 512).",
      },
    },
  },
  handler: async (args) => {
    const { dataUrl } = await loadImageArg(args);
    let content: string;
    let stats: Record<string, unknown>;
    try {
      ({ content, stats } = await chat(
        [
          { type: "text", content: str(args, "question", DEFAULT_QUESTION) },
          { type: "image", data_url: dataUrl },
        ],
        {
          systemPrompt: str(args, "system_prompt") || undefined,
          // No default cap: this model burns many reasoning tokens before its
          // message; a low cap truncates the answer entirely.
          maxOutputTokens: args.max_output_tokens
            ? Number(args.max_output_tokens)
            : undefined,
        },
      ));
    } catch (e) {
      // Surface LM Studio errors as tool errors rather than throwing (both
      // reach the client as isError, but this keeps direct handler use
      // consistent too).
      return { text: `Error: ${(e as Error).message}`, isError: true };
    }
    return { text: withStats(content, stats) };
  },
};

export const findClickTarget: McpTool = {
  name: "find_click_target",
  description:
    "Locate a UI target in a screenshot using a local LM Studio vision model " +
    "and return click coordinates in viewport CSS pixels — the same (x, y) " +
    "that browser click tools accept. The screenshot must be taken at CSS " +
    "pixel scale (1 image px = 1 CSS px) for coordinates to line up.",
  inputSchema: {
    type: "object",
    properties: {
      image: {
        type: "string",
        description: "Screenshot as base64 or data: URL (CSS-pixel scale).",
      },
      image_path: {
        type: "string",
        description:
          "Local file path to the screenshot, read by the server " +
          "(preferred: avoids pushing base64 through the model context).",
      },
      target: {
        type: "string",
        description:
          "What to click, e.g. 'the hamburger menu button' or 'the Settings item'.",
      },
      mime_type: {
        type: "string",
        description: "MIME type when passing raw base64 (default image/png).",
      },
      hint: {
        type: "string",
        description: "Optional extra context, e.g. 'sidebar is currently open'.",
      },
      viewport_width: {
        type: "number",
        description:
          "Live viewport width in CSS pixels (e.g. 1280). When given, the " +
          "model is asked to answer directly in viewport CSS pixels, ready " +
          "for a click.",
      },
      viewport_height: {
        type: "number",
        description: "Live viewport height in CSS pixels (e.g. 800).",
      },
      origin_x: {
        type: "number",
        description:
          "Viewport CSS-pixel x of the image's top-left corner, when the " +
          "image is a clip/crop of the page (for two-stage zoom refinement). " +
          "Added to the scaled x. Default 0.",
      },
      origin_y: {
        type: "number",
        description:
          "Viewport CSS-pixel y of the image's top-left corner for clips. " +
          "Default 0.",
      },
    },
  },
  handler: async (args) => {
    const { dataUrl, dims } = await loadImageArg(args);
    const systemPrompt =
      "You are a precise UI grounding assistant. You locate elements in " +
      "screenshots and return pixel coordinates. Answer ONLY with a single " +
      "JSON object, no prose, no code fences.";
    const vw = Number(args.viewport_width);
    const vh = Number(args.viewport_height);
    const hasViewport = Number.isFinite(vw) && Number.isFinite(vh);
    // Coordinate space: with viewport dims, ask for viewport CSS pixels
    // directly (vision models often reason in a "standard" viewport frame —
    // scaling a smaller image's pixels can double-count). Otherwise ask for
    // raw image pixels.
    const userPrompt =
      `Find the UI element described as: "${str(args, "target")}".\n` +
      (str(args, "hint") ? `Context: ${str(args, "hint")}\n` : "") +
      (hasViewport
        ? `This is a screenshot of a browser viewport that is ${vw} by ${vh} ` +
          "CSS pixels; the origin (0,0) is the top-left corner.\n"
        : dims
          ? `The image is ${dims.width}x${dims.height} pixels; the origin (0,0) is the top-left corner.\n`
          : "The origin (0,0) is the top-left corner.\n") +
      'Reply with exactly this JSON shape:\n' +
      `{"x": <integer, the horizontal center of the target in ${
        hasViewport ? "viewport CSS pixels" : "image pixels"
      }>, ` +
      '"y": <integer, the vertical center of the target in the same units>, ' +
      '"found": <true if clearly visible, else false>, ' +
      '"description": "<one short sentence describing what you found>"}';

    const { content, stats } = await chat(
      [
        { type: "text", content: userPrompt },
        { type: "image", data_url: dataUrl },
      ],
      { systemPrompt, temperature: 0 },
    );

    const parsed = extractJson(content);
    if (!parsed) {
      return {
        text: withStats(
          `Vision model did not return parsable JSON. Raw reply:\n${content}`,
          stats,
        ),
        isError: true,
      };
    }
    let x = Number(parsed.x);
    let y = Number(parsed.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return {
        text: withStats(
          `Vision model JSON missing valid coordinates: ${JSON.stringify(parsed)}`,
          stats,
        ),
        isError: true,
      };
    }

    // Canvas calibration: this vision model reports coordinates in a fixed
    // 1024x1024 internal frame regardless of image size or prompt wording
    // (empirically verified). Convert: real = model * frameSize / canvas.
    // Frame size = live viewport CSS px when given (recommended: pair with a
    // screenshot at CSS scale), else the image's own pixel size.
    const frameW = hasViewport ? vw : (dims?.width ?? VISION_CANVAS);
    const frameH = hasViewport ? vh : (dims?.height ?? VISION_CANVAS);
    parsed.model_x = Math.round(x);
    parsed.model_y = Math.round(y);
    if (VISION_CANVAS > 0) {
      x = (x / VISION_CANVAS) * frameW;
      y = (y / VISION_CANVAS) * frameH;
    }
    // Clips: offset by the crop's viewport origin.
    const ox = Number(args.origin_x);
    const oy = Number(args.origin_y);
    if (Number.isFinite(ox)) x += Math.round(ox);
    if (Number.isFinite(oy)) y += Math.round(oy);
    parsed.x = Math.round(x);
    parsed.y = Math.round(y);
    const ok = parsed.found !== false;
    return {
      text: withStats(
        JSON.stringify(parsed) +
          (hasViewport
            ? `\n[calibrated to viewport ${vw}x${vh} CSS px; ready for click]`
            : `\n[calibrated to image ${frameW}x${frameH} px]`) +
          (ok ? "" : "\n(target not found)"),
        stats,
      ),
      isError: !ok,
    };
  },
};

export const tools: McpTool[] = [describeImage, findClickTarget];
