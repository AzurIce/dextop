export {}

interface Widget {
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

const indicator = document.querySelector("aside")!
const states = new Map<string, string | undefined>()
let recoveryTimer: number | undefined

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
  indicator.classList.toggle("error", failed.length > 0)
  const message = failed.length
    ? failed.map(([name, message]) => `${name} · ${message}`).join(" / ")
    : [...states.values()].includes(undefined) ? "正在连接"
    : recoveryTimer ? "已恢复 · 自动更新中" : "自动更新中"
  if (indicator.textContent !== message) indicator.textContent = message
}

async function poll(key: string, panels: Panel[]) {
  try {
    const response = await fetch("/api/data/" + key, {headers: {"X-Dextop": "1"}, signal: AbortSignal.timeout(4500)})
    const data = await response.json()
    if (!response.ok) {
      status(key, "已断线 · " + (data.error || "请求失败"))
      return
    }
    try {
      for (const panel of panels) panel.data = data
      status(key)
    } catch (error) {
      status(key, error instanceof Error ? error.message : "组件异常")
    }
  } catch {
    status(key, "已断线 · 正在重试")
  }
}

async function start() {
  const widgets: Widget[] = await (await fetch("/api/widgets")).json()
  const groups = new Map<string, {panels: Panel[], interval: number}>()
  for (const widget of widgets) {
    await import(widget.module)
    if (!customElements.get(widget.element)) throw Error("组件未注册")
    const panel = document.createElement(widget.element) as Panel
    panel.id = widget.id
    if (widget.full_width) panel.classList.add("full-width")
    panel.config = widget.config
    panel.instance = widget.instance
    document.querySelector("main")!.append(panel)
    const key = widget.instance + "/" + widget.query
    if (!groups.has(key)) groups.set(key, {panels: [], interval: widget.refresh_ms})
    groups.get(key)!.panels.push(panel)
  }
  if (!groups.size) throw Error("未配置组件")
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
