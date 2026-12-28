# `render-dashboard-screenshot.ts`

Regenerates `docs/assets/cache-hit-dashboard.png` from a deterministic synthetic dataset so README screenshots stay reproducible without exposing real session logs.

## Quick usage

```bash
bun scripts/render-dashboard-screenshot.ts
```

This writes a temporary deterministic static HTML page using `genHTML(..., { live: false })` (omitting the wall-clock `Last updated` timestamp), captures at 2× DPI (`1460×1220` viewport, scrollbars hidden, `--lang=en-US`, `TZ=UTC`) via headless Chrome/Chromium, and Lanczos-downscales to `900×752` (`docs/assets/cache-hit-dashboard.png`) so it fills GitHub's README column cleanly while fitting inside Kate's `markdownpart` preview.

## Options

| Flag | Default | Description |
|------|---------|-------------|
| `-o, --output <path>` | `docs/assets/cache-hit-dashboard.png` | Destination PNG path |
| `--end-date <YYYY-MM-DD>` | Local today | Anchor date for the 11-month synthetic history |
| `--width <px>` | `900` | Target PNG width via Lanczos resize (`0` keeps raw `2920×2440` 2× capture) |
| `--html-only <path>` | — | Emit only the demo HTML and skip headless browser capture |
| `--browser <cmd>` | Auto (`google-chrome-stable`, `google-chrome`, `chromium`, `chromium-browser`) | Override browser binary |

## What the synthetic dataset shows

- **~530 deterministic calls** across ~11 months (multi-intensity days for the 53-week **Activity Heatmap**, plus dense recent calls so **Token Volume** bars render clearly; computed with UTC calendar math so counts do not shift across DST/timezones).
- **4 models / providers / producers**: `claude-sonnet-4-5` (`anthropic`), `deepseek-v3.2` (`deepseek`), `gpt-5.2-codex` (`openai`), and `gemini-2.5-pro` (`acp` / `pi`) with both `main` and `child` scopes.
- **Cost display**: uses default `normalizeCostDisplay(null)` (`USD` → `CNY @ 6.77`) regardless of `~/.config/opencode/cache-hit.json`.

## Sandboxed / headless notes

- Headless Chrome needs network access to load Chart.js (`cdn.jsdelivr.net`) and access to `/opt/google/chrome/` (run outside a restricted sandbox if needed).
- If no Chromium binary is available locally, generate the HTML with `--html-only /tmp/demo-dashboard.html`, open it in any browser at `1460×1220` (2× zoom/DPI), and save the screenshot to `docs/assets/cache-hit-dashboard.png`.
