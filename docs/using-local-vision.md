# Using local-vision (agent guide)

You have two vision tools, served by the `local-vision` MCP server
(a local binary that opencode spawns on demand — `~/.bun/bin/
local-vision-mcp --stdio`, or an HTTP daemon at `http://localhost:8084/mcp`
depending on how your machine registered it; either way the tools are
identical). They let you **see** images and screenshots through a local LM
Studio vision model — use them whenever an image matters and you can't read
it yourself.

- `describe_image` — ask a question about an image, get text back.
- `find_click_target` — locate a UI element in a screenshot, get **click-ready
  coordinates**.
- `calibrate_model` — one-time per model: fit its coordinate convention using
  the built-in reference page.

## What this server can and cannot do

**These tools are eyes only.** They take an image file and return text or
coordinates. They cannot navigate, screenshot, click, or interact with
anything — all of that is done by the **browse MCP** (`tools.browse.*`),
which drives your real Chrome browser. The two servers work as a pair:

```mermaid
flowchart LR
    B["browse: screenshot to file"] -- image_path --> V["local-vision: find_click_target"]
    V -- "{x, y}" --> C["browse: click"]
    C --> D["browse: verify"]
```

If you don't have the browse MCP available, you can still use these tools on
any image file you can put on disk — but there is nothing here that opens
pages on its own.

## When to use them (with browse MCP)

- A page renders information as an image, canvas, chart, or photo.
- A browse MCP `screenshot` came back as an image content block you can't
  view, and the DOM doesn't tell you what it *looks like*.
- UI elements are invisible to browse's `snapshot` (no role, no name, no ref
  — e.g. divs/spans styled to look like buttons) so coordinates are the only
  way to click them.
- You need to verify what a page *looks like* (not just its DOM state).

Don't use them when browse's `snapshot` already gives you a ref — clicking by
ref is cheaper and exact. Vision is the fallback for the visually-only world.

## Golden rule: pass files, not base64

Both tools accept `image` (base64/data URL) and `image_path` (local file).
**Always prefer `image_path`**: the server reads the file itself, so
megabytes never pass through your context, and the server learns the image's
true dimensions to tell the model what coordinate space to answer in.

With browse MCP: screenshot **to a path**, never inline:

```
screenshot({ tab, format: "jpeg", quality: 90, scale: "css", path: "…/shot.jpg" })
```

then `image_path: "…/shot.jpg"`.

## The vision→click recipe (with browse MCP, verified)

Every step except 4 happens in browse MCP; only step 4 is a call to
local-vision:

```
1. browse:  navigate({ url, allowedOrigins: ["http://localhost:8084", …] })
2. browse:  emulate({ tab, viewport: { width: 1280, height: 800, deviceScaleFactor: 2 } })
3. browse:  screenshot({ tab, format: "jpeg", quality: 90, scale: "css", path: SHOT })
4. vision:  find_click_target({ image_path: SHOT, target: "…",
                                 viewport_width: 1280, viewport_height: 800 })
5. browse:  click({ tab, x: result.x, y: result.y })
6. browse:  verify: eval DOM state or wait_for text — never assume the click landed
```

`find_click_target` returns JSON:

```json
{"x": 63, "y": 322, "found": true, "description": "…"}
```

- `x`, `y` — **viewport CSS pixels when `viewport_width/height` are passed**
  (otherwise image pixels): pass them straight to browse `click({x, y})`.
  No scaling on your side, and the server does not apply hidden rescaling.
- `found: false` → the model could not see the target. Read `description`,
  adjust the target wording, or re-screenshot (maybe a menu must be opened
  first — this tool only sees what is visible *right now*).

## Hints

**Screenshots (browse MCP)**
- `deviceScaleFactor: 2` is not optional: at dpr 1 browse saves screenshots
  at **0.5x resolution** and small text becomes unreadable to the model.
  With dpr 2, `scale: "css"` files come out at full viewport resolution.
- Pin the viewport with browse's `emulate` before screenshotting so
  coordinates stay deterministic across retries.
- `format: "jpeg", quality: 90` keeps files small; PNG only if you need
  pixel-perfect edges or browse's `labels: true` (PNG-only).

**Targets**
- Describe targets like a human would: "the hamburger menu button (three
  stacked horizontal lines) in the top-left corner" beats "menu".
- High-contrast, sizeable targets (icons, big buttons) ground almost
  perfectly. Small low-contrast text in dark sidebars is the model's weak
  spot — if the first click misses, re-screenshot (state may have changed),
  re-ask with a more specific target, or open the containing UI first.
**Multi-step UI (via browse MCP)**
- Open the container (menu, dropdown) with browse **before** asking for the
  item inside it — the tool only grounds what is visible *right now*.
- If state changed after a browse click, take a **fresh** browse screenshot
  before the next `find_click_target`.

**Clipping to zoom (two-stage refinement)**
For a target the model keeps missing: screenshot a `clip` around the area,
then pass `origin_x`/`origin_y` (the clip's viewport top-left) plus
`viewport_width/height` = the clip size. Returned x/y are back in full
viewport coordinates. With dpr 2, clips save at full resolution, so this is a
real zoom.

**Verification (browse MCP)**
- browse's `eval` runs in an isolated world: page JS globals
  (`window.foo`) are invisible to it. Verify via DOM: classes, textContent,
  element visibility.
- browse's `screenshot_diff` tells you whether a click actually changed the
  page.
- The vision model can hallucinate. For anything consequential, cross-check
  with browse's `eval` on the DOM — reading text from a screenshot should be
  verified against the source when the page is also in your snapshot.

**Latency / errors**
- Expect seconds per call depending on the model and prompt (stats are
  appended to every reply: total/reasoning tokens, tok/s, time-to-first-token).
- Thinking models (e.g. Holo) add ~80–220 reasoning tokens per locate call.
  LM Studio's native API may not expose an off switch; do **not** set a low
  `max_output_tokens`, or the reply can be truncated before the JSON answer
  (the tool reports "no message output" in that case).
- `Error: Settings not set` / `Error: Settings invalid` → create or fix
  `local-vision.json` next to the `local-vision-mcp` binary (`base_url`,
  `model`, optional `api_token`).
- `Error: LM Studio … no message output` → the model burned its token budget
  on reasoning; don't set `max_output_tokens` unless you must.
- `image_path not found` → use an absolute path inside the approved temp
  folder (`/private/var/folders/.../T/opencode/…`), the same place browse
  saves screenshots.
- If the MCP shows "failed/ECONNREFUSED", the HTTP daemon isn't running:
  start `local-vision-mcp` (it lives in `~/.bun/bin`), then reconnect.
  (If your machine uses the stdio registration, opencode spawns it
  automatically — this error means the binary or LM Studio is missing
  instead.)

**Reading pages (OCR-ish)**
`describe_image` with a question like "read the top story and summarize it"
works well at full resolution, including small grey subtext. It is genuinely
reading pixels — verify critical details against the DOM when the page is
also in your snapshot.

**No MCP registration? Use the CLI**
The binary has `describe` / `find` subcommands using the same handlers (exit
codes: 0 ok, 1 model error, 2 bad args):

```
local-vision-mcp describe shot.jpg "what is in this image?"
local-vision-mcp find shot.jpg "the hamburger menu button"
```

**Verifying the pipeline after a model swap**
Run `local-vision-mcp serve` and open `http://localhost:8084/` — the page
embedded in the binary is a self-documenting smoke test with three
a11y-invisible targets (hamburger → "Purge cache" sidebar item → "Sign out"
dropdown row). Run the vision→click recipe on each; the page's checklist
turns green per hit. All three green = the whole stack (binary → LM Studio →
click) is healthy.

## Coordinate space and calibration

`find_click_target` asks the model for coordinates in the units you supplied:
viewport CSS pixels when `viewport_width/height` are given, otherwise the
image's pixel dimensions. If the model natively answers in another convention
(0–1000 grid, fixed canvas), the active profile carries the conversion:

```json
"active": "holo",
"models": {
  "holo": {
    "base_url": "http://localhost:1234",
    "model": "mlx-community/Holo-3.1-4B-4bit",
    "coordinates": { "space": "normalized", "max": 1000 }
  }
}
```

Only one model is loaded at a time; switch profiles by changing `active`.

Run `local-vision-mcp calibrate` once after switching models instead of
guessing. It uses two bundled reference images, needs no server or browser,
and writes the result into the active profile. The MCP tool
`calibrate_model()` with no arguments does the same.

For a custom reference, use the built-in page at
`http://localhost:8084/?calibrate=1`: read
`JSON.parse(document.getElementById('vision-targets').textContent)`, screenshot,
then call `calibrate_model({ image_path, viewport_width, viewport_height,
targets })`.

It writes `coordinates` only when the fit is consistent at both reference
sizes. If the model is inconsistent, it returns an error and writes nothing —
that model is not suitable for click grounding; use a grounding model or
verify/retry manually. Returned coordinates are always **unverified**: click,
then check the outcome.

## Quick reference

| Need | Do |
|---|---|
| What's in this image? | `describe_image({ image_path, question })` |
| Where do I click? | browse screenshot → `find_click_target({ image_path, target, viewport_width, viewport_height })` → browse `click({x, y})` |
| Small/elusive target | browse `screenshot` with `clip` → same call + `origin_x/origin_y` |
| UI item in a closed menu | browse-click its visible control first, re-screenshot |
| Did my click work? | browse `eval` / `wait_for` / `screenshot_diff` |
| MCP not registered? | `local-vision-mcp describe/find` CLI subcommands |
| New/swapped model? | `local-vision-mcp calibrate` (or `calibrate_model()`), then verify the three targets |
| Model swapped, clicks still miss? | use a grounding model — see the calibration section |

**This server never navigates or interacts with pages.** browse MCP drives
the browser; local-vision only interprets pixels you hand it.

Human-facing setup, build, and registration instructions: `README.md`.

