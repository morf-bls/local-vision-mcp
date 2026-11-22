/**
 * bun test preload (bunfig.toml [test] preload).
 * Runs before any test file — and therefore before src/lmstudio.ts is ever
 * imported — so the module-level env reads point at test fakes, never the
 * real LM Studio. The fake itself is started per-file in beforeAll.
 */
process.env.LMSTUDIO_BASE_URL = "http://localhost:8923";
process.env.LMSTUDIO_MODEL = "fake/model";
