const TIP_MAX_WIDTH = 360
const TIP_VIEWPORT_PAD = 16

function heatmapCellFromTarget(node: EventTarget | null): HTMLElement | null {
  const el = node as HTMLElement | null
  return el && el.closest ? (el.closest(".hm-cell") as HTMLElement | null) : null
}

export function createTooltipController(): {
  show: (el: HTMLElement, x: number, y: number) => void
  hide: () => void
  bindStaticTriggers: () => void
  bindHeatmapGrid: (gridEl: HTMLElement | null, onSelectDate: (dateStr: string) => void) => void
} {
  const tipEl = document.createElement("div")
  tipEl.className = "tip-box"
  document.body.appendChild(tipEl)

  function show(el: HTMLElement, x: number, y: number): void {
    tipEl.textContent = el.getAttribute("data-tip")
    tipEl.style.display = "block"
    const maxLeft =
      typeof window !== "undefined" && window.innerWidth
        ? Math.max(8, window.innerWidth - TIP_MAX_WIDTH - TIP_VIEWPORT_PAD)
        : x
    tipEl.style.left = `${Math.min(x, maxLeft)}px`
    tipEl.style.top = `${y + 14}px`
  }

  function hide(): void {
    tipEl.style.display = "none"
  }

  function bindStaticTriggers(): void {
    document.querySelectorAll<HTMLElement>(".tip-trigger").forEach((el) => {
      el.tabIndex = 0
      el.setAttribute("aria-label", el.getAttribute("data-tip") || "")
      el.addEventListener("mouseenter", (e) => show(el, e.clientX, e.clientY))
      el.addEventListener("mousemove", (e) => show(el, e.clientX, e.clientY))
      el.addEventListener("mouseleave", hide)
      el.addEventListener("focus", () => {
        const r = el.getBoundingClientRect()
        show(el, r.left, r.bottom)
      })
      el.addEventListener("blur", hide)
    })
  }

  function bindHeatmapGrid(gridEl: HTMLElement | null, onSelectDate: (dateStr: string) => void): void {
    if (!gridEl) return
    gridEl.addEventListener("click", (e) => {
      const cell = heatmapCellFromTarget(e.target)
      if (!cell) return
      const d = cell.getAttribute("data-date")
      if (d) onSelectDate(d)
    })
    gridEl.addEventListener("mouseover", (e) => {
      const cell = heatmapCellFromTarget(e.target)
      if (cell) show(cell, e.clientX, e.clientY)
    })
    gridEl.addEventListener("mousemove", (e) => {
      const cell = heatmapCellFromTarget(e.target)
      if (cell) show(cell, e.clientX, e.clientY)
      else hide()
    })
    gridEl.addEventListener("mouseout", (e) => {
      if (!heatmapCellFromTarget(e.relatedTarget)) hide()
    })
    gridEl.addEventListener("focusin", (e) => {
      const cell = heatmapCellFromTarget(e.target)
      if (cell && cell.getBoundingClientRect) {
        const r = cell.getBoundingClientRect()
        show(cell, r.left, r.bottom)
      }
    })
    gridEl.addEventListener("focusout", hide)
  }

  return { show, hide, bindStaticTriggers, bindHeatmapGrid }
}
