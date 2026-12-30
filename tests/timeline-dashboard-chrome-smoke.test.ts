import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { genHTML } from "../scripts/timeline-dashboard.ts"
import { normalizeCostDisplay, normalizeCostDisplayEmbed } from "../src/format-cost.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"

function findChrome(): { bin: string; error: null } | { bin: null; error: string } {
  const candidates = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"]
  const reasons: string[] = []
  for (const cmd of candidates) {
    const bin = Bun.which(cmd)
    if (!bin) {
      reasons.push(`${cmd}: not found on PATH`)
      continue
    }
    // Verify the binary is actually executable in this environment (not blocked by a sandbox)
    const probe = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 5_000 })
    if (probe.status === 0) return { bin, error: null }
    const stderr = probe.stderr?.trim().replace(/\s+/g, " ")
    const base = probe.error?.message ?? probe.signal ?? `exit ${probe.status}`
    const detail = stderr ? `${base}: ${stderr}` : base
    reasons.push(`${cmd} (${bin}): --version failed (${detail})`)
  }
  return { bin: null, error: reasons.join("; ") }
}

const RUN_CHROME_SMOKE = process.env.RUN_CHROME_SMOKE === "1"

function makeRecord(over: Partial<LlmCallRecord>): LlmCallRecord {
  return {
    schema: 1,
    producer: "opencode/1.18.0",
    recordedAt: "2026-01-05T10:00:00.000Z",
    sessionId: "ses_1",
    rootSessionId: "ses_1",
    scope: "main",
    messageKey: "ses_1:msg_1",
    providerId: "anthropic",
    modelId: "claude-sonnet-4-5",
    created: "2026-01-05T10:00:00.000Z",
    completedAt: "2026-01-05T10:00:01.000Z",
    durationMs: 1000,
    isComplete: true,
    input: 500,
    output: 100,
    reasoning: 25,
    cacheRead: 1500,
    cacheWrite: 0,
    cost: 0.02,
    hitPercent: 75.0,
    skippedForHit: false,
    skippedForMetrics: false,
    ...over,
  }
}

describe("timeline-dashboard headless Chrome smoke", () => {
  test.skipIf(!RUN_CHROME_SMOKE)(
    "renders real DOM without errors, resists __proto__/malformed dates, and enforces stepper boundaries",
    async () => {
      const chrome = findChrome()
      if (!chrome.bin) {
        throw new Error(`RUN_CHROME_SMOKE=1 requires a working Chrome/Chromium binary: ${chrome.error}`)
      }
      const dir = await mkdtemp(join(tmpdir(), "cache-hit-chrome-smoke-"))
      try {
        const records: LlmCallRecord[] = [
          makeRecord({ messageKey: "ses_1:m1", created: "2026-01-02T10:00:00.000Z" }),
          makeRecord({ messageKey: "ses_1:m2", created: "2026-01-05T10:00:00.000Z" }),
          // Adversarial malformed records injected directly into HTML data payload
          makeRecord({ messageKey: "ses_1:bad_proto", created: "__proto__" }),
          makeRecord({ messageKey: "ses_1:bad_zzzz", created: "zzzz" }),
        ]
        const cost = normalizeCostDisplayEmbed(normalizeCostDisplay(null))
        const rawHtml = genHTML(records, cost, { live: false })

        const errorCaptureScript = `
<script>
window.__chromeSmokeErrors = [];
window.addEventListener("error", function(e) { window.__chromeSmokeErrors.push(String(e.message || e)); });
window.addEventListener("unhandledrejection", function(e) { window.__chromeSmokeErrors.push(String(e.reason || e)); });
var origConsoleError = console.error;
console.error = function() {
  window.__chromeSmokeErrors.push(Array.from(arguments).map(String).join(" "));
  if (origConsoleError) return origConsoleError.apply(console, arguments);
};
</script>
`

        const probeScript = `
<script>
(function() {
  var hmCells = Array.from(document.querySelectorAll("#heatmapGrid [data-date]"));
  var nanCells = hmCells.filter(function(el) {
    var d = el.getAttribute("data-date") || "";
    var t = el.getAttribute("title") || "";
    return d.indexOf("NaN") !== -1 || t.indexOf("NaN") !== -1;
  }).length;

  var prevBtn = document.getElementById("dayPrev");
  var nextBtn = document.getElementById("dayNext");
  var initialNextDisabled = nextBtn ? nextBtn.disabled : null;

  var dfEl = document.getElementById("filterDateFrom");
  var dtEl = document.getElementById("filterDateTo");
  if (dfEl && dtEl && nextBtn) {
    dfEl.value = "2025-12-15";
    dtEl.value = "2025-12-15";
    dfEl.dispatchEvent(new Event("change"));
    dtEl.dispatchEvent(new Event("change"));
    nextBtn.click();
  }
  var jumpedNextFrom = dfEl ? dfEl.value : null;
  var jumpedNextTo = dtEl ? dtEl.value : null;
  var prevDisabledAtMin = prevBtn ? prevBtn.disabled : null;

  if (dfEl && dtEl && prevBtn) {
    dfEl.value = "2026-02-01";
    dtEl.value = "2026-02-01";
    dfEl.dispatchEvent(new Event("change"));
    dtEl.dispatchEvent(new Event("change"));
    prevBtn.click();
  }
  var jumpedPrevFrom = dfEl ? dfEl.value : null;
  var jumpedPrevTo = dtEl ? dtEl.value : null;

  var result = {
    errors: window.__chromeSmokeErrors || [],
    protoPolluted: ("calls" in Object.prototype) || ("tokens" in Object.prototype) || ("cost" in Object.prototype),
    heatmapCellCount: hmCells.length,
    nanCells: nanCells,
    initialNextDisabled: initialNextDisabled,
    jumpedNextFrom: jumpedNextFrom,
    jumpedNextTo: jumpedNextTo,
    prevDisabledAtMin: prevDisabledAtMin,
    jumpedPrevFrom: jumpedPrevFrom,
    jumpedPrevTo: jumpedPrevTo
  };
  var pre = document.createElement("pre");
  pre.id = "__chrome_smoke_result";
  pre.textContent = JSON.stringify(result);
  document.body.appendChild(pre);
})();
</script>
`
        const offlineHtml = rawHtml.replace(/<script\s+src="https?:\/\/[^"]+"><\/script>/g, "")
        const instrumented = offlineHtml
          .replace("</head>", `${errorCaptureScript}</head>`)
          .replace("</body>", `${probeScript}</body>`)
        const htmlPath = join(dir, "smoke.html")
        await Bun.write(htmlPath, instrumented)

        const res = spawnSync(
          chrome.bin,
          [
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--no-first-run",
            "--no-default-browser-check",
            `--user-data-dir=${join(dir, "chrome-profile")}`,
            "--lang=en-US",
            "--virtual-time-budget=1500",
            "--dump-dom",
            `file://${htmlPath}`,
          ],
          {
            encoding: "utf8",
            timeout: 20_000,
            env: { ...process.env, TZ: "UTC", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
          },
        )

        expect(res.error).toBeUndefined()
        expect(res.status).toBe(0)

        const match = res.stdout.match(/<pre id="__chrome_smoke_result">([\s\S]*?)<\/pre>/)
        expect(match).not.toBeNull()
        const decoded = match![1]!
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
        const report = JSON.parse(decoded) as {
          errors: string[]
          protoPolluted: boolean
          heatmapCellCount: number
          nanCells: number
          initialNextDisabled: boolean
          jumpedNextFrom: string
          jumpedNextTo: string
          prevDisabledAtMin: boolean
          jumpedPrevFrom: string
          jumpedPrevTo: string
        }

        expect(report.errors).toEqual([])
        expect(report.protoPolluted).toBe(false)
        expect(report.heatmapCellCount).toBeGreaterThan(0)
        expect(report.nanCells).toBe(0)
        expect(report.initialNextDisabled).toBe(true)
        expect(report.jumpedNextFrom).toBe("2026-01-02")
        expect(report.jumpedNextTo).toBe("2026-01-02")
        expect(report.prevDisabledAtMin).toBe(true)
        expect(report.jumpedPrevFrom).toBe("2026-01-05")
        expect(report.jumpedPrevTo).toBe("2026-01-05")
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
    45_000,
  )
})
