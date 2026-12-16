import {Panel, Poller, createComposer} from "./editor.js"
import {
  CatalogItem,
  LayoutDocV3,
  PersistenceMode,
  STORAGE_KEY,
  catalogKey,
  normalizeLayoutDoc,
  readBrowserLayout,
} from "./layout.js"

type Theme = "light" | "dark"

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
  const connecting = !failed.length && states.size > 0 && [...states.values()].includes(undefined)
  indicator.classList.toggle("error", failed.length > 0)
  indicator.dataset.state = failed.length ? "error" : connecting ? "connecting" : "ok"
  const message = failed.length
    ? failed.map(([name, message]) => `${name} · ${message}`).join(" / ")
    : !states.size ? "待添加组件"
    : connecting ? "正在连接"
    : recoveryTimer ? "已恢复 · 自动更新中" : "自动更新中"
  if (indicatorText.textContent !== message) indicatorText.textContent = message
}

interface Stream {
  key: string
  interval: number
  panels: Set<Panel>
  running: boolean
  timer?: number
  lastData?: unknown
  hasLastData: boolean
  refresh: () => void
}

function createPoller(): Poller {
  const streams = new Map<string, Stream>()

  async function poll(stream: Stream) {
    try {
      const response = await fetch("/api/data/" + stream.key, {
        headers: {"X-Dextop": "1"},
        signal: AbortSignal.timeout(4500),
      })
      const data = await response.json()
      if (!response.ok) {
        status(stream.key, "已断线 · " + (data.error || "请求失败"))
        return
      }
      stream.lastData = data
      stream.hasLastData = true
      let message = ""
      for (const panel of stream.panels) {
        try {
          panel.data = data
        } catch (error) {
          message = error instanceof Error ? error.message || "组件异常" : "组件异常"
        }
      }
      status(stream.key, message)
    } catch {
      status(stream.key, "已断线 · 正在重试")
    }
  }

  return {
    register(instance: string, query: string, refreshMs: number, panel: Panel) {
      const key = `${instance}/${query}`
      let stream = streams.get(key)
      if (!stream) {
        const created: Stream = {
          key,
          interval: refreshMs,
          panels: new Set([panel]),
          running: false,
          hasLastData: false,
          refresh() {
            window.clearTimeout(created.timer)
            if (document.hidden || created.running || !created.panels.size) return
            created.running = true
            void poll(created).finally(() => {
              created.running = false
              if (!document.hidden && created.panels.size) {
                created.timer = window.setTimeout(created.refresh, created.interval)
              }
            })
          },
        }
        streams.set(key, created)
        states.set(key, undefined)
        renderStatus()
        document.addEventListener("visibilitychange", created.refresh)
        created.refresh()
        return
      }
      stream.panels.add(panel)
      if (stream.hasLastData) {
        try {
          panel.data = stream.lastData
        } catch {
          // Ignore stale cached replay; next scheduled poll will refresh it.
        }
      }
    },

    unregister(instance: string, query: string, panel: Panel) {
      const key = `${instance}/${query}`
      const stream = streams.get(key)
      if (!stream) return
      stream.panels.delete(panel)
      if (stream.panels.size === 0) {
        window.clearTimeout(stream.timer)
        document.removeEventListener("visibilitychange", stream.refresh)
        streams.delete(key)
        states.delete(key)
        renderStatus()
      }
    },
  }
}

const moduleCache = new Map<string, Promise<void>>()
function loadModule(modulePath: string): Promise<void> {
  let promise = moduleCache.get(modulePath)
  if (!promise) {
    promise = import(modulePath).then(() => undefined)
    moduleCache.set(modulePath, promise)
  }
  return promise
}

async function start() {
  const [catResp, layoutResp] = await Promise.all([
    fetch("/api/catalog"),
    fetch("/api/layout"),
  ])
  if (!catResp.ok || !layoutResp.ok) throw Error("初始化接口加载失败")
  const catData = await catResp.json() as {items: CatalogItem[]}
  const serverLayout = await layoutResp.json() as LayoutDocV3

  const catalog = Array.isArray(catData?.items) ? catData.items : []
  if (!catalog.length) throw Error("未配置组件")
  const catalogMap = new Map(catalog.map(item => [catalogKey(item.instance, item.widget), item]))

  const persistence: PersistenceMode = serverLayout.persistence === "server" ? "server" : "browser"
  const emptyDoc: LayoutDocV3 = {
    version: 3,
    persistence,
    desktop: {toolbars: [], cards: []},
    mobile: {toolbars: [], cards: []},
  }
  const seedLayout = normalizeLayoutDoc(serverLayout, catalogMap, emptyDoc)

  let initialLayout = seedLayout
  if (persistence === "browser") {
    let storedRaw: string | null = null
    try {
      storedRaw = localStorage.getItem(STORAGE_KEY)
    } catch {
      storedRaw = null
    }
    initialLayout = readBrowserLayout(storedRaw, catalogMap, seedLayout)
  }

  const poller = createPoller()
  const composer = createComposer({
    catalog,
    catalogMap,
    initialLayout,
    seedLayout,
    persistence,
    loadModule,
    poller,
  })
  await composer.start()
}

start().catch(() => status("看板", "配置或模块加载失败，请刷新"))
