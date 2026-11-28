/**
 * Settings for the vision backend, read from `local-vision.json`.
 *
 * Location: next to the compiled binary (`local-vision-mcp`), or the current
 * working directory when running from source (`bun run src/index.ts`).
 *
 * The file can hold several named model profiles, with `active` selecting the
 * one to use. Only one model is expected to be loaded in LM Studio at a time;
 * switch profiles by changing `active` (and loading that model).
 *
 * A flat single-model file (`{"base_url": ..., "model": ...}`) is still
 * accepted for backwards compatibility.
 *
 * Settings are read lazily on each use, so fixing the file or switching the
 * active profile does not require restarting a running MCP session.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const CONFIG_FILENAME = "local-vision.json";

/** True when this module is bundled into a `bun build --compile` executable. */
const COMPILED =
  Bun.main.includes("$bunfs") || Bun.embeddedFiles.length > 0;

/** Folder that should contain local-vision.json. */
export function configDir(): string {
  return COMPILED ? dirname(process.execPath) : process.cwd();
}

/** Absolute path of the settings file. */
export function configPath(): string {
  return join(configDir(), CONFIG_FILENAME);
}

export type CoordinateSpace = "pixels" | "normalized" | "canvas";

export interface CoordinatesConfig {
  /** How the model expresses coordinates. */
  space: CoordinateSpace;
  /**
   * Upper bound of the model's coordinate grid for "normalized"/"canvas"
   * (default 1000 / 1024). Unused for "pixels".
   */
  max?: number;
}

export const DEFAULT_COORDINATE_MAX: Record<"normalized" | "canvas", number> = {
  normalized: 1000,
  canvas: 1024,
};

/** One named model profile. */
export interface ModelProfile {
  baseUrl: string;
  model: string;
  apiToken?: string;
  coordinates: CoordinatesConfig;
}

/** Resolved settings: the active profile plus the profile name. */
export interface VisionConfig extends ModelProfile {
  /** Active profile name; undefined for a legacy flat config. */
  profile?: string;
}

const EXAMPLE = {
  active: "holo",
  models: {
    holo: {
      base_url: "http://localhost:1234",
      model: "google/gemma-3-4b",
    },
  },
};

/** Thrown for a missing or invalid settings file. */
export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsError";
  }
}

/**
 * Read and validate the settings file. Throws `SettingsError` with a message
 * that is safe to show to a calling model as a tool error.
 */
export function loadConfig(path = configPath()): VisionConfig {
  if (!existsSync(path)) {
    throw new SettingsError(
      `Settings not set: ${path} was not found.\n` +
        `Create it with:\n${JSON.stringify(EXAMPLE, null, 2)}`,
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new SettingsError(
      `Settings invalid: ${path}: not valid JSON (${(e as Error).message})`,
    );
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SettingsError(
      `Settings invalid: ${path}: expected a JSON object`,
    );
  }

  const obj = raw as Record<string, unknown>;
  if (obj.models != null) {
    return loadActiveProfile(obj, path);
  }

  // Legacy flat single-model file.
  return parseProfile(obj, path);
}

function loadActiveProfile(
  obj: Record<string, unknown>,
  path: string,
): VisionConfig {
  const models = obj.models;
  if (typeof models !== "object" || Array.isArray(models) || models === null) {
    throw new SettingsError(
      `Settings invalid: ${path}: "models" must be an object of named profiles`,
    );
  }
  const active = obj.active;
  if (typeof active !== "string" || !active.trim()) {
    throw new SettingsError(
      `Settings invalid: ${path}: "active" must name one of the entries in "models"`,
    );
  }
  const profile = (models as Record<string, unknown>)[active];
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    throw new SettingsError(
      `Settings invalid: ${path}: active profile "${active}" was not found in "models"`,
    );
  }
  return {
    ...parseProfile(profile as Record<string, unknown>, `${path}#models.${active}`),
    profile: active,
  };
}

function parseProfile(obj: Record<string, unknown>, where: string): ModelProfile {
  const baseUrl = requiredString(obj, "base_url", where);
  const model = requiredString(obj, "model", where);

  let apiToken: string | undefined;
  if (obj.api_token != null) {
    if (typeof obj.api_token !== "string") {
      throw new SettingsError(
        `Settings invalid: ${where}: "api_token" must be a string`,
      );
    }
    apiToken = obj.api_token || undefined;
  }

  return {
    // Tolerate a trailing slash: endpoints are appended directly.
    baseUrl: baseUrl.replace(/\/+$/, ""),
    model,
    apiToken,
    coordinates: parseCoordinates(obj, where),
  };
}

function parseCoordinates(
  obj: Record<string, unknown>,
  where: string,
): CoordinatesConfig {
  const raw = obj.coordinates;
  if (raw == null) return { space: "pixels" };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new SettingsError(
      `Settings invalid: ${where}: "coordinates" must be an object`,
    );
  }
  const coords = raw as Record<string, unknown>;
  const space = coords.space;
  if (space !== "pixels" && space !== "normalized" && space !== "canvas") {
    throw new SettingsError(
      `Settings invalid: ${where}: "coordinates.space" must be one of ` +
        `"pixels", "normalized", "canvas"`,
    );
  }
  if (space === "pixels") return { space };

  let max = DEFAULT_COORDINATE_MAX[space];
  if (coords.max != null) {
    if (typeof coords.max !== "number" || !Number.isFinite(coords.max) || coords.max <= 0) {
      throw new SettingsError(
        `Settings invalid: ${where}: "coordinates.max" must be a positive number`,
      );
    }
    max = coords.max;
  }
  return { space, max };
}

/**
 * Persist a coordinate convention for the active profile, preserving other
 * profiles and keys. "pixels" removes the block (it is the default).
 */
export function saveCoordinates(
  coordinates: CoordinatesConfig,
  path = configPath(),
): void {
  loadConfig(path); // validate before rewriting
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const target =
    raw.models != null && typeof raw.active === "string"
      ? (raw.models as Record<string, Record<string, unknown>>)[raw.active]
      : raw;
  if (!target) {
    throw new SettingsError(
      `Settings invalid: ${path}: could not find active profile to update`,
    );
  }
  if (coordinates.space === "pixels") {
    delete target.coordinates;
  } else {
    target.coordinates = { space: coordinates.space, max: coordinates.max };
  }
  writeFileSync(path, JSON.stringify(raw, null, 2) + "\n");
}

function requiredString(
  obj: Record<string, unknown>,
  key: string,
  where: string,
): string {
  const value = obj[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new SettingsError(
      `Settings invalid: ${where}: "${key}" must be a non-empty string`,
    );
  }
  return value.trim();
}
