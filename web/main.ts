import {WidgetMeta, createGrid} from "./editor.js"

type Theme = "light" | "dark"

interface Widget extends WidgetMeta {
  id: string
  module: string
  element: string
  instance: string
  query: string
  refresh_ms: number
  full_width: boolean
  config: Record<string, unknown>
}

interface Panel extends HTMLElement {
  data: unknown
  config: Widget["config"]
  instance: string
}

const THEME_KEY = "dextop-theme"
const MOON_ICON = '<path d="M13.2 9.8A5.5 5.5 0 0 1 6.2 2.8a5.5 5.5 0 1 0 7 7z"/>'
const SUN_ICON = '<circle cx="8" cy="8" r="2.8"/><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1"/>'

const indicator = document.querySelector<HTMLElement>("aside")!
const indicatorText = indicator.querySelector<HTMLElement>(".dx-status-text") ?? indicator
const themeToggle = document.querySelector<HTMLButtonElement>("#theme-toggle")
const states = new Map<string, string | undefined>()
let recoveryTimer: number | undefined

function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light"
}

function renderThemeButton(theme: Theme) {
  if (!themeToggle) return
  const dark = theme === "dark"
  const icon = themeToggle.querySelector<SVGSVGElement>(".dx-theme-icon")
  const label = themeToggle.querySelector<HTMLElement>(".dx-theme-label")
  if (icon) icon.innerHTML = dark ? SUN_ICON : MOON_ICON
  if (label) label.textContent = dark ? "浅色" : "深色"
  themeToggle.setAttribute("aria-label", dark ? "切换为浅色主题" : "切换为深色主题")
  themeToggle.setAttribute("aria-pressed", String(dark))
}

function setTheme(theme: Theme, persist = true) {
  const root = document.documentElement
  root.dataset.theme = theme
  root.style.colorScheme = theme
  if (persist) {
    try {
      localStorage.setItem(THEME_KEY, theme)
    } catch {
      // Ignore storage errors in restricted environments.
    }
  }
  renderThemeButton(theme)
  window.dispatchEvent(new CustomEvent("dextop:themechange", {detail: {theme}}))
}

renderThemeButton(currentTheme())
themeToggle?.addEventListener("click", () => {
  setTheme(currentTheme() === "dark" ? "light" : "dark")
})
window.addEventListener("storage", event => {
  if (event.key !== THEME_KEY) return
  const next: Theme = event.newValue === "dark" ? "dark" : "light"
  if (next !== currentTheme()) setTheme(next, false)
})

function status(key: string, error = "") {
  const recovered = states.get(key) && !error
  states.set(key, error)
  if (recovered) {
    window.clearTimeout(recoveryTimer)
    recoveryTimer = window.setTimeout(() => {
      recoveryTimer = undefined
      renderStatus()
    }, 5000)
  }
  renderStatus()
}

function renderStatus() {
  const failed = [...states].filter(([, message]) => message)
  const connecting = !failed.length && (!states.size || [...states.values()].includes(undefined))
  indicator.classList.toggle("error", failed.length > 0)
  indicator.dataset.state = failed.length ? "error" : connecting ? "connecting" : "ok"
  const message = failed.length
    ? failed.map(([name, message]) => `${name} · ${message}`).join(" / ")
    : connecting ? "正在连接"
    : recoveryTimer ? "已恢复 · 自动更新中" : "自动更新中"
  if (indicatorText.textContent !== message) indicatorText.textContent = message
}

async function poll(key: string, panels: Panel[]) {
  try {
    const response = await fetch("/api/data/" + key, {headers: {"X-Dextop": "1"}, signal: AbortSignal.timeout(4500)})
    const data = await response.json()
    if (!response.ok) {
      status(key, "已断线 · " + (data.error || "请求失败"))
      return
    }
    let message = ""
    for (const panel of panels) {
      try { panel.data = data }
      catch (error) { message = error instanceof Error ? error.message || "组件异常" : "组件异常" }
    }
    status(key, message)
  } catch {
    status(key, "已断线 · 正在重试")
  }
}

async function start() {
  const widgets: Widget[] = await (await fetch("/api/widgets")).json()
  const groups = new Map<string, {panels: Panel[], interval: number}>()
  const grid = createGrid()
  for (const widget of widgets) {
    await import(widget.module)
    if (!customElements.get(widget.element)) throw Error("组件未注册")
    const panel = document.createElement(widget.element) as Panel
    panel.id = widget.id
    panel.dataset.dextopInstance = widget.instance
    panel.dataset.dextopWidget = widget.id
    panel.config = widget.config
    panel.instance = widget.instance
    grid.add(panel, widget)
    const key = widget.instance + "/" + widget.query
    if (!groups.has(key)) groups.set(key, {panels: [], interval: widget.refresh_ms})
    groups.get(key)!.panels.push(panel)
  }
  if (!groups.size) throw Error("未配置组件")
  grid.start()
  for (const [key, {panels, interval}] of groups) {
    states.set(key, undefined)
    let running = false
    let timer: number | undefined
    async function refresh() {
      window.clearTimeout(timer)
      if (document.hidden || running) return
      running = true
      await poll(key, panels)
      running = false
      if (!document.hidden) timer = window.setTimeout(refresh, interval)
    }
    document.addEventListener("visibilitychange", refresh)
    void refresh()
  }
}

start().catch(() => status("看板", "配置或模块加载失败，请刷新"))
