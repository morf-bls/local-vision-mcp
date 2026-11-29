/**
 * Tool definitions for the vision MCP server.
 */
import {
  applyCoordinates,
  fitCoordinates,
  type CalibrationFit,
  type CalibrationSample,
  type CalibrationResidual,
} from "./calibration";
import { REFERENCE_IMAGES, type ReferenceTarget } from "./calibration/reference";
import { configPath, loadConfig, saveCoordinates, type CoordinatesConfig } from "./config";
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
    reasoning_output_tokens?: number;
  };
  const bits: string[] = [];
  if (s.total_output_tokens != null) bits.push(`${s.total_output_tokens} out tok`);
  if (s.reasoning_output_tokens != null)
    bits.push(`${s.reasoning_output_tokens} reasoning tok`);
  if (s.tokens_per_second != null) bits.push(`${s.tokens_per_second.toFixed(1)} tok/s`);
  if (s.time_to_first_token_seconds != null)
    bits.push(`ttft ${s.time_to_first_token_seconds.toFixed(2)}s`);
  return bits.length ? `${text}\n\n[local-vision stats: ${bits.join(", ")}]` : text;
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
    // Validate settings first so a missing config is the error the caller sees.
    loadConfig();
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

const GROUNDING_SYSTEM_PROMPT =
  "You are a precise UI grounding assistant. You locate elements in " +
  "screenshots and return coordinates. Answer ONLY with a single " +
  "JSON object, no prose, no code fences.";

interface LocateOptions {
  dataUrl: string;
  dims: { width: number; height: number } | null;
  target: string;
  hint?: string;
  vw?: number;
  vh?: number;
}

type LocateOutcome =
  | {
      ok: true;
      parsed: Record<string, unknown>;
      x: number;
      y: number;
      stats: Record<string, unknown>;
      hasViewport: boolean;
      vw: number;
      vh: number;
    }
  | { ok: false; reason: string; stats: Record<string, unknown> };

/** Call the model once and parse a {x, y} point (raw, untransformed). */
async function locateTarget(opts: LocateOptions): Promise<LocateOutcome> {
  const hasViewport =
    Number.isFinite(opts.vw) &&
    Number.isFinite(opts.vh) &&
    (opts.vw ?? 0) > 0 &&
    (opts.vh ?? 0) > 0;
  const vw = opts.vw ?? 0;
  const vh = opts.vh ?? 0;
  const dims = opts.dims;

  const userPrompt =
    `Find the UI element described as: "${opts.target}".\n` +
    (opts.hint ? `Context: ${opts.hint}\n` : "") +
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
      { type: "image", data_url: opts.dataUrl },
    ],
    { systemPrompt: GROUNDING_SYSTEM_PROMPT, temperature: 0 },
  );

  const parsed = extractJson(content);
  if (!parsed) {
    return {
      ok: false,
      reason: `Vision model did not return parsable JSON. Raw reply:\n${content}`,
      stats,
    };
  }
  const point = pointFromParsed(parsed);
  if (!point) {
    return {
      ok: false,
      reason: `Vision model JSON missing valid coordinates: ${JSON.stringify(parsed)}`,
      stats,
    };
  }
  return {
    ok: true,
    parsed,
    x: point.x,
    y: point.y,
    stats,
    hasViewport,
    vw,
    vh,
  };
}

/**
 * Accept either `{x, y}` or a coordinate-pair array (`{"x":[x,y]}`), which
 * Qwen-style grounding models sometimes emit.
 */
function pointFromParsed(
  parsed: Record<string, unknown>,
): { x: number; y: number } | null {
  for (const value of [parsed.x, parsed.y, parsed.coordinates, parsed.point]) {
    if (Array.isArray(value) && value.length >= 2) {
      const x = Number(value[0]);
      const y = Number(value[1]);
      if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
    }
  }
  const x = Number(parsed.x);
  const y = Number(parsed.y);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

export const findClickTarget: McpTool = {
  name: "find_click_target",
  description:
    "Locate a UI target in a screenshot using a local LM Studio vision model " +
    "and return click coordinates in viewport CSS pixels — the same (x, y) " +
    "that browser click tools accept. The screenshot must be taken at CSS " +
    "pixel scale (1 image px = 1 CSS px) for coordinates to line up. " +
    "Coordinates are converted using the model's configured convention " +
    "(local-vision.json -> coordinates) when one is set. Always verify the " +
    "click afterwards; coordinates are unverified.",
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
          "Added to x. Default 0.",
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
    // Validate settings first so a missing config is the error the caller sees.
    const config = loadConfig();
    const { dataUrl, dims } = await loadImageArg(args);
    const loc = await locateTarget({
      dataUrl,
      dims,
      target: str(args, "target"),
      hint: str(args, "hint") || undefined,
      vw: Number(args.viewport_width),
      vh: Number(args.viewport_height),
    });
    if (!loc.ok) return { text: withStats(loc.reason, loc.stats), isError: true };

    const { parsed, stats } = loc;
    let x = loc.x;
    let y = loc.y;
    const frameW = loc.hasViewport ? loc.vw : dims?.width;
    const frameH = loc.hasViewport ? loc.vh : dims?.height;

    // Apply the configured per-model coordinate convention (pixels by
    // default). Calibration writes this; the calling agent never does math.
    if (config.coordinates.space !== "pixels") {
      if (!frameW || !frameH) {
        return {
          text: withStats(
            `Cannot convert "${config.coordinates.space}" model coordinates ` +
              "without viewport_width/height or image dimensions.",
            stats,
          ),
          isError: true,
        };
      }
      ({ x, y } = applyCoordinates(x, y, config.coordinates, frameW, frameH));
    }

    // Clips: offset by the crop's viewport origin.
    const ox = Number(args.origin_x);
    const oy = Number(args.origin_y);
    if (Number.isFinite(ox)) x += Math.round(ox);
    if (Number.isFinite(oy)) y += Math.round(oy);
    parsed.x = Math.round(x);
    parsed.y = Math.round(y);

    const ok = parsed.found !== false;
    const spaceNote =
      config.coordinates.space === "pixels"
        ? "model pixels"
        : `${config.coordinates.space} 0..${config.coordinates.max ?? ""} -> pixels`;
    return {
      text: withStats(
        JSON.stringify(parsed) +
          (loc.hasViewport
            ? `\n[coordinates in viewport ${loc.vw}x${loc.vh} CSS px (${spaceNote}); ` +
              "unverified — verify after clicking]"
            : frameW && frameH
              ? `\n[coordinates in image ${frameW}x${frameH} px (${spaceNote}); ` +
                "unverified — verify after clicking]"
              : `\n[coordinates as reported by the model (${spaceNote}); ` +
                "unverified — verify after clicking]") +
          (ok ? "" : "\n(target not found)"),
        stats,
      ),
      isError: !ok,
    };
  },
};

interface CalibrationTargetArg {
  name: string;
  description?: string;
  x: number;
  y: number;
}

export interface ReferenceCalibrationResult {
  width: number;
  height: number;
  ok: boolean;
  coordinates: CoordinatesConfig;
  scale: { x: number; y: number };
  residuals: CalibrationResidual[];
  maxResidual: number;
  inliers: number;
  outliers: number;
  tolerance: number;
  message: string;
}

export interface CalibrationRunResult {
  ok: boolean;
  coordinates: CoordinatesConfig;
  profile?: string;
  written: boolean;
  configPath: string;
  references: ReferenceCalibrationResult[];
  message: string;
}

function failedReference(
  width: number,
  height: number,
  message: string,
): ReferenceCalibrationResult {
  return {
    width,
    height,
    ok: false,
    coordinates: { space: "pixels" },
    scale: { x: 0, y: 0 },
    residuals: [],
    maxResidual: 0,
    inliers: 0,
    outliers: 0,
    tolerance: 0,
    message,
  };
}

function fromFit(
  width: number,
  height: number,
  fit: CalibrationFit,
): ReferenceCalibrationResult {
  return {
    width,
    height,
    ok: fit.ok,
    coordinates: fit.coordinates,
    scale: { x: round2(fit.scaleX), y: round2(fit.scaleY) },
    residuals: fit.residuals,
    maxResidual: fit.maxResidual,
    inliers: fit.inliers,
    outliers: fit.outliers,
    tolerance: round2(fit.tolerance),
    message: fit.message,
  };
}

/** Locate each known target in one image and fit the coordinate convention. */
async function calibrateImage(opts: {
  dataUrl: string;
  dims: { width: number; height: number } | null;
  width: number;
  height: number;
  targets: CalibrationTargetArg[];
}): Promise<ReferenceCalibrationResult> {
  const samples: CalibrationSample[] = [];
  for (const target of opts.targets) {
    const loc = await locateTarget({
      dataUrl: opts.dataUrl,
      dims: opts.dims,
      target: target.description || target.name,
      vw: opts.width,
      vh: opts.height,
    });
    if (!loc.ok) {
      return failedReference(
        opts.width,
        opts.height,
        `target "${target.name}": ${loc.reason}`,
      );
    }
    samples.push({
      name: target.name,
      truthX: target.x,
      truthY: target.y,
      observedX: loc.x,
      observedY: loc.y,
    });
  }
  return fromFit(opts.width, opts.height, fitCoordinates(samples, opts.width, opts.height));
}

/**
 * Calibrate the active model against two bundled reference images. Shared by
 * the CLI `calibrate` subcommand and the default `calibrate_model` MCP call.
 * A convention must fit both reference resolutions before it is written.
 */
export async function calibrateActiveModel(
  opts: { write?: boolean } = {},
): Promise<CalibrationRunResult> {
  const config = loadConfig();
  const references: ReferenceCalibrationResult[] = [];

  for (const ref of REFERENCE_IMAGES) {
    const buf = Buffer.from(await Bun.file(ref.path).arrayBuffer());
    const dataUrl = `data:image/png;base64,${buf.toString("base64")}`;
    references.push(
      await calibrateImage({
        dataUrl,
        dims: { width: ref.width, height: ref.height },
        width: ref.width,
        height: ref.height,
        targets: ref.targets as ReferenceTarget[],
      }),
    );
  }

  const allOk = references.every((r) => r.ok);
  const conventions = new Set(
    references.map((r) => `${r.coordinates.space}:${r.coordinates.max ?? ""}`),
  );
  const consistent = allOk && conventions.size === 1;
  const coordinates = consistent
    ? references[0]!.coordinates
    : ({ space: "pixels" } as CoordinatesConfig);
  const written = consistent && opts.write !== false;
  if (written) saveCoordinates(coordinates);

  const failed = references.find((r) => !r.ok);
  const message = !allOk
    ? `calibration failed at ${failed?.width}x${failed?.height}: ${failed?.message}`
    : conventions.size > 1
      ? `coordinate convention differs between reference sizes ` +
        `(${[...conventions].join(" vs ")}); not writing a calibration`
      : `${references[0]!.message}; verified at ` +
        references.map((r) => `${r.width}x${r.height}`).join(", ");

  return {
    ok: consistent,
    coordinates,
    profile: config.profile,
    written,
    configPath: configPath(),
    references,
    message,
  };
}

export const calibrateModel: McpTool = {
  name: "calibrate_model",
  description:
    "Calibrate a vision model's coordinate convention. With no arguments it " +
    "uses two bundled reference images (recommended, no browser needed). " +
    "Optionally pass a custom screenshot + known target centers. Fits pixels " +
    "/ normalized / canvas and writes the result to the active profile in " +
    "local-vision.json when the fit is consistent at both reference sizes. " +
    "Use after switching models. If inconsistent, nothing is written.",
  inputSchema: {
    type: "object",
    properties: {
      image: {
        type: "string",
        description:
          "Optional custom reference screenshot as base64 or data: URL. Omit " +
          "to use the bundled references.",
      },
      image_path: {
        type: "string",
        description:
          "Optional local path to a custom reference screenshot. Omit to use " +
          "the bundled references.",
      },
      mime_type: {
        type: "string",
        description: "MIME type when passing raw base64 (default image/png).",
      },
      viewport_width: {
        type: "number",
        description: "Reference viewport width in CSS pixels (e.g. 1280).",
      },
      viewport_height: {
        type: "number",
        description: "Reference viewport height in CSS pixels (e.g. 800).",
      },
      targets: {
        type: "array",
        minItems: 2,
        description:
          "Ground-truth targets: name (for diagnostics), optional description " +
          "(what to ask the model), and true center x/y in the same space as " +
          "the viewport/image.",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            description: { type: "string" },
            x: { type: "number" },
            y: { type: "number" },
          },
          required: ["name", "x", "y"],
        },
      },
      write: {
        type: "boolean",
        description:
          "Write the detected coordinates block to local-vision.json when the " +
          "fit is consistent (default true).",
      },
    },
  },
  handler: async (args) => {
    const custom = args.targets != null || args.image != null || args.image_path != null;
    if (!custom) {
      const run = await calibrateActiveModel({ write: args.write !== false });
      return {
        text:
          JSON.stringify(run) +
          (run.ok
            ? run.written
              ? `\n[calibration saved; future find_click_target calls are converted automatically]`
              : `\n[calibration found but not written (write:false)]`
            : `\n[model not calibrated; verify clicks or switch to a grounding model]`),
        isError: !run.ok,
      };
    }

    loadConfig();
    const { dataUrl, dims } = await loadImageArg(args);
    const vw = Number(args.viewport_width);
    const vh = Number(args.viewport_height);
    const hasViewport = Number.isFinite(vw) && Number.isFinite(vh) && vw > 0 && vh > 0;
    const frameW = hasViewport ? vw : dims?.width;
    const frameH = hasViewport ? vh : dims?.height;
    if (!frameW || !frameH) {
      return {
        text:
          "Calibration needs viewport_width/height, or an image_path whose " +
          "dimensions can be read.",
        isError: true,
      };
    }

    const targets = parseCalibrationTargets(args.targets);
    if (!targets.ok) return { text: targets.reason, isError: true };

    const samples: CalibrationSample[] = [];
    for (const target of targets.value) {
      const loc = await locateTarget({
        dataUrl,
        dims,
        target: target.description || target.name,
        vw,
        vh,
      });
      if (!loc.ok) {
        return {
          text: withStats(
            `Calibration failed on target "${target.name}": ${loc.reason}`,
            loc.stats,
          ),
          isError: true,
        };
      }
      samples.push({
        name: target.name,
        truthX: target.x,
        truthY: target.y,
        observedX: loc.x,
        observedY: loc.y,
      });
    }

    const fit = fitCoordinates(samples, frameW, frameH);
    const written = fit.ok && args.write !== false;
    if (written) saveCoordinates(fit.coordinates);

    return {
      text:
        JSON.stringify({
          ok: fit.ok,
          coordinates: fit.coordinates,
          scale: { x: round2(fit.scaleX), y: round2(fit.scaleY) },
          residuals: fit.residuals,
          maxResidual: fit.maxResidual,
          inliers: fit.inliers,
          outliers: fit.outliers,
          tolerance: round2(fit.tolerance),
          configPath: configPath(),
          written,
          message: fit.message,
        }) +
        (fit.ok
          ? written
            ? `\n[calibration saved; future find_click_target calls are converted automatically]`
            : `\n[calibration found but not written (write:false)]`
          : `\n[model not calibrated; verify clicks or switch to a grounding model]`),
      isError: !fit.ok,
    };
  },
};

function parseCalibrationTargets(
  raw: unknown,
): { ok: true; value: CalibrationTargetArg[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length < 2) {
    return { ok: false, reason: "targets must be an array with at least 2 entries" };
  }
  const value: CalibrationTargetArg[] = [];
  for (const [i, entry] of raw.entries()) {
    const t = entry as Record<string, unknown>;
    if (!t || typeof t !== "object") {
      return { ok: false, reason: `targets[${i}] must be an object` };
    }
    const name = typeof t.name === "string" ? t.name.trim() : "";
    const x = Number(t.x);
    const y = Number(t.y);
    if (!name || !Number.isFinite(x) || !Number.isFinite(y)) {
      return {
        ok: false,
        reason: `targets[${i}] needs a name and finite x/y (true center)`,
      };
    }
    value.push({
      name,
      description: typeof t.description === "string" ? t.description : undefined,
      x,
      y,
    });
  }
  return { ok: true, value };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export const tools: McpTool[] = [describeImage, findClickTarget, calibrateModel];
