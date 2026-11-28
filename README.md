# local-vision-mcp

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A Bun-only MCP server that gives any calling model **eyes**: it takes an
image (typically a browser screenshot from the browse MCP), sends it to a
locally loaded LM Studio vision model, and returns the answer — or click
coordinates ready for browse MCP's `click({x, y})`.

- MCP over Streamable HTTP: `http://localhost:8084/mcp` (stateless) — or
  `--stdio` for clients that spawn on demand
- Self-documenting vision test page (embedded in the binary):
  `http://localhost:8084/` — see the smoke-test section below
- Health check: `http://localhost:8084/healthz`
- Vision backend: LM Studio, configured by `local-vision.json` next to the
  binary (`base_url`, `model`, optional `api_token`)

## Tools

| Tool | Input | Output |
|---|---|---|
| `describe_image` | `image` or `image_path`, `question?` | Vision model's text answer |
| `find_click_target` | `image_path`, `target`, `viewport_width/height?`, `origin_x/y?` (for clips) | JSON `{x, y, found, description}` in viewport CSS px — feed straight to browse `click` |
| `calibrate_model` | reference screenshot + viewport + known target centers | Detects the model's coordinate convention and writes it to `local-vision.json` |

Detailed call schemas, calibration steps, and how to add/switch models:
[`mcp-calls.md`](./mcp-calls.md).

`image_path` is preferred for screenshots: the server reads the file itself,
so megabytes of base64 never pass through the calling model's context.

Coordinates are returned in the space the tool asks for: viewport CSS pixels
when `viewport_width/height` are supplied, otherwise image pixels. If the
configured model answers in a different convention (0–1000 grid, fixed canvas),
run `local-vision-mcp calibrate` once; the conversion is then applied
automatically and the calling agent never does coordinate math.

## Run

Running the binary with no arguments prints usage — nothing starts silently.

```sh
local-vision-mcp --help          # full usage, modes, env vars
local-vision-mcp serve           # HTTP server: test page + /mcp endpoint
local-vision-mcp serve --port 9   # override the port (default 8084, PORT env)
local-vision-mcp --stdio         # MCP over stdin/stdout — opencode spawns it
                                   # on demand; exits when the session ends
local-vision-mcp calibrate       # calibrate the active model (bundled references)
local-vision-mcp --version

# from source, same flags:
bun run src/index.ts serve
```

Build the standalone binary (Bun runtime embedded, no file deps):

```sh
bun run build          # -> ~/.bun/bin/local-vision-mcp
```

## Settings (`local-vision.json`)

The server reads settings from `local-vision.json` **next to the binary**
(when running from source, the current working directory):

```json
{
  "active": "holo",
  "models": {
    "holo": {
      "base_url": "http://localhost:1234",
      "model": "mlx-community/Holo-3.1-4B-4bit",
      "coordinates": { "space": "normalized", "max": 1000 }
    },
    "gemma": {
      "base_url": "http://localhost:1234",
      "model": "google/gemma-3-4b"
    }
  }
}
```

| Key | Required | Meaning |
|---|---|---|
| `active` | yes | which named profile to use |
| `models` | yes | map of profile name → backend settings |
| `base_url` | per profile | LM Studio address |
| `model` | per profile | vision model id loaded in LM Studio |
| `api_token` | no | bearer token for LM Studio |
| `coordinates` | no | that model's coordinate convention (default `{"space":"pixels"}`) |

Only one model is expected to be loaded in LM Studio at a time. Switch by
loading another model and changing `active`; no restart is needed (settings
are read per call). Calibration is stored per profile.

A flat single-model file is still accepted for compatibility:

```json
{ "base_url": "http://localhost:1234", "model": "google/gemma-3-4b" }
```

`coordinates.space` is one of:

- `pixels` (default) — model reports viewport/image pixels.
- `normalized` — model reports a `0..max` grid (default `max: 1000`).
- `canvas` — model reports a fixed `0..max` square frame (default `max: 1024`).

Do not hand-tune this unless you know the model; use `calibrate_model` below.

If the file is missing or invalid, the server still starts: `/healthz`
returns `503`, and tool calls reply with a `Settings not set` / `Settings
invalid` error explaining where the file belongs. CLI `describe`/`find` print
the error and exit `1`.

`PORT` (8084) and `--port` remain environment/CLI options.

### Calibrating a new model

Grounding models often report coordinates in a different convention than
viewport pixels (0–1000 grids and fixed canvases are common). Calibrate once
per model:

```sh
local-vision-mcp calibrate
```

That uses two bundled reference images (1280×800 and 1920×1080), needs no
server or browser, and writes the result into the active profile. It exits
`0` on success and `1` if the model is inconsistent.

The MCP tool `calibrate_model` accepts the same no-argument call. For a custom
reference image, pass `image_path`, viewport size, and known `targets`; the
built-in page at `http://localhost:8084/?calibrate=1` exposes the current
targets as `#vision-targets`.

Calibration fits `pixels` / `normalized` / `canvas` and writes `coordinates`
into the **active profile** only when residuals are small at both reference
sizes. If the model is inconsistent (e.g. Gemma: x and y scale differently),
it writes nothing and reports that the model is unsuitable for click
grounding. Calibrate again after switching `active` to a different model.

## Register with opencode

**Recommended: stdio (spawn on demand, no daemon):**

```sh
opencode mcp add local-vision --global -- ~/.bun/bin/local-vision-mcp --stdio
```

Config equivalent (note: opencode does **not** expand `~` in `command`
entries — use the absolute path, e.g. `/Users/you/.bun/bin/...`):

```jsonc
{
  "mcp": {
    "servers": {
      "local-vision": {
        "type": "local",
        "command": ["/Users/you/.bun/bin/local-vision-mcp", "--stdio"]
      }
    }
  }
}
```

**Alternative: remote HTTP (requires the daemon running first):**

```sh
local-vision-mcp &          # start the daemon
opencode mcp add local-vision --global --url http://localhost:8084/mcp
```

New-machine setup order matters for the HTTP variant: start the binary
*before* opencode connects, or the MCP shows `ECONNREFUSED` until
`opencode service restart`. The stdio variant has no such ordering problem.

## CLI (manual testing)

The compiled binary has `describe` and `find` subcommands (same handlers as
the MCP tools) — no server needed:

```sh
local-vision-mcp describe shot.jpg "what is in this image?"
local-vision-mcp find shot.jpg "the hamburger menu button"
```

Exit codes: `0` success, `1` model/tool error (message printed), `2` bad
arguments (usage shown). Works from source too:
`bun run src/index.ts find shot.jpg "target"`.

## The built-in vision loop smoke test

The test page embedded in the binary (`http://localhost:8084/` in serve mode)
is itself a self-documenting smoke test. Its controls are deliberately
invisible to accessibility snapshots (no roles, no labels) — vision
coordinates are the only way to click them — and the page explains the loop
and tracks your progress:

```sh
local-vision-mcp serve     # then open http://localhost:8084/
```

Run the vision→click instructions below against the three targets listed on
the page (hamburger → "Purge cache" in the sidebar → "Sign out" in the Account
dropdown). Each card in the page's checklist lights up green when its target
is actually clicked — all three green means the whole stack (binary → LM
Studio → click) is healthy. Ideal after a model swap or on a
new machine.

## Instructions for a calling model without vision

Copy this into the system prompt of any agent that has the browse MCP and the
local-vision MCP but cannot see images — or point the agent at
`docs/using-local-vision.md` in this repo, which expands the same steps with
recovery hints and error handling:

```text
You cannot see images, so use local-vision to see for you:

1. browse mcp: emulate the viewport to 1280x800, deviceScaleFactor 2
2. browse mcp: screenshot to a file (never inline)
3. local-vision mcp: find_click_target(image_path, target, viewport 1280x800)
4. browse mcp: click the returned {x, y}

If the click misses, re-screenshot and retry with a more specific target.
Open closed menus before locating items inside them. To read a page instead
of clicking, call describe_image on the same screenshot with a question.
```

## Tests

```sh
bun test          # 92 tests, ~600ms — fully hermetic (fake LM Studio, no browser)
bun check         # typecheck
```

Run these after any code change. Coverage:

- `test/unit.test.ts` — pure logic: data-URL normalization, PNG/JPEG/WebP
  dimension parsing, JSON extraction from model prose, the full JSON-RPC
  core (initialize, tools/list, tools/call, errors, batches, notifications)
- `test/integration.test.ts` — the vision tools against a fake LM Studio:
  settings loading, prompt assembly, image/file loading, coordinate
  pass-through and configured conversions (viewport, image-dims, clip-origin),
  `calibrate_model` fit + config write, stats, and every error path (no message
  output, unparsable replies, `found:false`, bad input)
- `test/config.test.ts` — `local-vision.json` loading/validation: missing
  file, malformed JSON, missing keys, trailing-slash trim, optional token,
  coordinates conventions, named profiles + `active`, and saving calibration
  without losing other profiles/keys
- `test/calibration.test.ts` — coordinate fitting: pixels / normalized 1000 /
  canvas 1024 detection, inconsistent-model rejection, application math
- `test/cli.test.ts` — the `describe`/`find` subcommands: argument
  validation, exit codes (2 usage / 1 error / 0 ok), output correctness,
  missing settings
- `test/entry.test.ts` — entry-point surface: bare invocation prints usage,
  `serve [--port N]`, `--version`, unknown-option rejection
- `test/web.test.ts` — the served routes (`/`, `/healthz`, 404), the embedded
  test page's contents, MCP-over-HTTP
  semantics (405 GET, 406 missing accept, 400 parse error, initialize
  headers, tools/call end-to-end), the `--stdio` transport, and the
  missing-settings behavior (503 + tool error)

No real LM Studio or browser is needed: `test/setup.ts` (bunfig preload)
creates a temp `local-vision.json` and `chdir`s into it before any module
loads. Settings are read lazily per call, so no import-order tricks are
required.

## Config
Settings live in `local-vision.json` next to the binary (or in the current
folder when run from source) — see the Settings section above. Only the HTTP
port remains an environment variable:

```bash
`PORT` (8084)
```
