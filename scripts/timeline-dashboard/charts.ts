import type { ChartSeries, CostDisplayState } from "./metrics.ts"

export type ChartInstance = {
  data: {
    labels: string[]
    datasets: Array<{ data: Array<number | null>; label?: string }>
  }
  options: {
    scales: {
      y?: { stacked?: boolean }
      y1?: { title?: { text?: string } }
    }
  }
  update: (mode?: string) => void
}

export type ChartCtor = new (ctx: unknown, config: unknown) => ChartInstance

declare const Chart: ChartCtor | undefined

export function chartAvailable(): boolean {
  return typeof Chart !== "undefined"
}

function chartCtx(id: string): unknown {
  try {
    return (document.getElementById(id) as HTMLCanvasElement | null)?.getContext("2d") ?? null
  } catch {
    return null
  }
}

export function createDashboardCharts(getCostDisplay: () => CostDisplayState): {
  render: (series: ChartSeries, stacked: boolean) => void
} {
  let chartTokens: ChartInstance | null = null
  let chartHitCost: ChartInstance | null = null
  let chartDuration: ChartInstance | null = null

  function buildTokenChart(series: ChartSeries, stacked: boolean): void {
    if (!chartAvailable() || !Chart) return
    const ctx = chartCtx("chartTokens")
    if (!ctx) return
    if (chartTokens) {
      chartTokens.data.labels = series.labels
      chartTokens.data.datasets[0]!.data = series.dIn
      chartTokens.data.datasets[1]!.data = series.dOut
      chartTokens.data.datasets[2]!.data = series.dCr
      chartTokens.data.datasets[3]!.data = series.dCw
      if (chartTokens.options.scales.y) chartTokens.options.scales.y.stacked = stacked
      chartTokens.update("none")
      return
    }
    chartTokens = new Chart(ctx, {
      type: "bar",
      data: {
        labels: series.labels,
        datasets: [
          { label: "Input", data: series.dIn, backgroundColor: "#58a6ff80", borderColor: "#58a6ff", borderWidth: 1 },
          { label: "Output", data: series.dOut, backgroundColor: "#3fb95080", borderColor: "#3fb950", borderWidth: 1 },
          { label: "Cache Read", data: series.dCr, backgroundColor: "#d2992280", borderColor: "#d29922", borderWidth: 1 },
          { label: "Cache Write", data: series.dCw, backgroundColor: "#a371f780", borderColor: "#a371f7", borderWidth: 1 },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        scales: {
          x: { ticks: { color: "#8b949e", maxRotation: 45, maxTicksLimit: 20 }, grid: { color: "#21262d" } },
          y: { stacked, beginAtZero: true, ticks: { color: "#8b949e" }, grid: { color: "#21262d" } },
        },
        plugins: { legend: { labels: { color: "#e6edf3", boxWidth: 12, padding: 12 } } },
      },
    })
  }

  function buildHitCostChart(series: ChartSeries): void {
    if (!chartAvailable() || !Chart) return
    const ctx = chartCtx("chartHitCost")
    if (!ctx) return
    const costLabel = getCostDisplay().chartLabel
    if (chartHitCost) {
      chartHitCost.data.labels = series.labels
      chartHitCost.data.datasets[0]!.data = series.dHit
      chartHitCost.data.datasets[1]!.data = series.dCost
      chartHitCost.data.datasets[1]!.label = costLabel
      if (chartHitCost.options.scales.y1?.title) chartHitCost.options.scales.y1.title.text = costLabel
      chartHitCost.update("none")
      return
    }
    chartHitCost = new Chart(ctx, {
      type: "line",
      data: {
        labels: series.labels,
        datasets: [
          {
            label: "Hit %",
            data: series.dHit,
            yAxisID: "y",
            borderColor: "#3fb950",
            backgroundColor: "#3fb95022",
            fill: true,
            tension: 0.2,
            pointRadius: 2,
            pointBackgroundColor: "#3fb950",
          },
          {
            label: costLabel,
            data: series.dCost,
            yAxisID: "y1",
            borderColor: "#f85149",
            backgroundColor: "#f8514922",
            fill: true,
            tension: 0.2,
            pointRadius: 2,
            pointBackgroundColor: "#f85149",
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        scales: {
          x: { ticks: { color: "#8b949e", maxRotation: 45, maxTicksLimit: 20 }, grid: { color: "#21262d" } },
          y: {
            type: "linear",
            position: "left",
            min: 0,
            max: 100,
            ticks: { color: "#3fb950" },
            grid: { color: "#21262d" },
            title: { display: true, text: "Hit %", color: "#3fb950" },
          },
          y1: {
            type: "linear",
            position: "right",
            suggestedMin: 0,
            ticks: { color: "#f85149" },
            grid: { display: false },
            title: { display: true, text: costLabel, color: "#f85149" },
          },
        },
        plugins: { legend: { labels: { color: "#e6edf3", boxWidth: 12, padding: 12 } } },
      },
    })
  }

  function buildDurationChart(series: ChartSeries): void {
    if (!chartAvailable() || !Chart) return
    const ctx = chartCtx("chartDuration")
    if (!ctx) return
    if (chartDuration) {
      chartDuration.data.labels = series.labels
      chartDuration.data.datasets[0]!.data = series.dDur
      chartDuration.update("none")
      return
    }
    chartDuration = new Chart(ctx, {
      type: "bar",
      data: {
        labels: series.labels,
        datasets: [
          { label: "Duration (ms)", data: series.dDur, backgroundColor: "#58a6ff80", borderColor: "#58a6ff", borderWidth: 1 },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        scales: {
          x: { ticks: { color: "#8b949e", maxRotation: 45, maxTicksLimit: 20 }, grid: { color: "#21262d" } },
          y: { beginAtZero: true, ticks: { color: "#8b949e" }, grid: { color: "#21262d" } },
        },
        plugins: { legend: { labels: { color: "#e6edf3", boxWidth: 12, padding: 12 } } },
      },
    })
  }

  return {
    render(series: ChartSeries, stacked: boolean) {
      buildTokenChart(series, stacked)
      buildHitCostChart(series)
      buildDurationChart(series)
    },
  }
}
