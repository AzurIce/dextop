export {}

interface Snapshot {
  profile?: Profile
  host: string
  sampled_at_ms: number
  cpu_percent: number
  memory_used_bytes: number
  memory_total_bytes: number
}

function validate(s: Snapshot) {
  if (!s || typeof s.host !== "string" || !s.host ||
      !Number.isSafeInteger(s.sampled_at_ms) ||
      !Number.isFinite(s.cpu_percent) || s.cpu_percent < 0 || s.cpu_percent > 100 ||
      !Number.isSafeInteger(s.memory_total_bytes) || s.memory_total_bytes <= 0 ||
      !Number.isSafeInteger(s.memory_used_bytes) || s.memory_used_bytes < 0 ||
      s.memory_used_bytes > s.memory_total_bytes) throw Error("快照格式异常")
  if (Math.abs(Date.now() - s.sampled_at_ms) > 5000) throw Error("数据过期或时钟偏差")
}

const cardStyle = `
  *, *::before, *::after { box-sizing: border-box }
  :host {
    display: block;
    min-width: 0;
    background: var(--dx-surface, #ffffff);
    border: 1px solid var(--dx-border, rgba(15, 23, 42, 0.08));
    border-radius: 12px;
    box-shadow: var(--dx-shadow-card, 0 1px 2px rgba(15, 23, 42, 0.03));
    overflow: hidden;
  }
  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px 16px;
    padding: 8px 16px;
    min-height: 52px;
    flex-wrap: wrap;
  }
  .bar:not(.has-overview) {
    justify-content: flex-start;
  }
  .bar-left {
    display: flex;
    align-items: center;
    min-width: 0;
  }
  .bar:not(.has-overview) .bar-left {
    display: none;
  }
  .bar-right {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    margin-left: auto;
    min-width: 0;
  }
  .bar:not(.has-overview) .bar-right {
    margin-left: 0;
  }
  @media (max-width: 650px) {
    .bar {
      padding: 8px 12px;
      gap: 6px 8px;
      min-height: 48px;
    }
    .bar-right {
      width: 100%;
      margin-left: 0;
      gap: 4px;
    }
  }
`

function dockIntoCard(el: HTMLElement, instance: string, slotName: "overview" | "metric") {
  const parent = el.parentElement
  if (!parent || parent.tagName !== "MAIN") return
  let card = el.previousElementSibling as HTMLElement | null
  if (!card || card.dataset.systemInstance !== instance) {
    card = document.createElement("div")
    card.dataset.systemInstance = instance
    card.classList.add("full-width")
    card.style.setProperty("--panel-columns", "1 / -1")
    const shadow = card.attachShadow({mode: "open"})
    shadow.innerHTML = `<style>${cardStyle}</style>
      <div class="bar">
        <div class="bar-left"><slot name="overview"></slot></div>
        <div class="bar-right"><slot name="metric"></slot></div>
      </div>
      <slot name="drawer"></slot>`
    const bar = shadow.querySelector<HTMLElement>(".bar")!
    const overviewSlot = shadow.querySelector<HTMLSlotElement>('slot[name="overview"]')!
    const syncOverview = () => bar.classList.toggle("has-overview", overviewSlot.assignedElements().length > 0)
    overviewSlot.addEventListener("slotchange", syncOverview)
    el.before(card)
  }
  el.slot = slotName
  card.append(el)
}

const common = `
  *, *::before, *::after { box-sizing: border-box }
  :host {
    display: block;
    min-width: 0;
    color: var(--dx-text, #141517);
    font-family: var(--dx-font-sans, system-ui, sans-serif);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }
`

class Overview extends HTMLElement {
  instance!: string
  root = this.attachShadow({mode: "open"})
  mounted = false

  connectedCallback() {
    if (!this.mounted) {
      this.mounted = true
      this.root.innerHTML = `<style>${common}
        .host-id {
          display: flex;
          align-items: center;
          gap: 4px 10px;
          flex-wrap: wrap;
          min-width: 0;
        }
        .dot {
          width: 6px;
          height: 6px;
          border-radius: 999px;
          background: var(--dx-ok, #1b7f4b);
          flex-shrink: 0;
        }
        b {
          font-size: 14px;
          font-weight: 500;
          line-height: 1.3;
          color: var(--dx-text, #141517);
        }
        small {
          font-family: var(--dx-font-mono, ui-monospace, monospace);
          font-variant-numeric: tabular-nums;
          font-size: 12px;
          color: var(--dx-text-muted, #767c87);
          white-space: nowrap;
        }
      </style>
      <div class="host-id">
        <span class="dot" aria-hidden="true"></span>
        <b>—</b>
        <small><span></span> · <time>—</time></small>
      </div>`
      this.root.querySelector("small span")!.textContent = this.instance
    }
    dockIntoCard(this, this.instance, "overview")
  }

  set data(s: Snapshot) {
    validate(s)
    this.root.querySelector("b")!.textContent = s.host
    const time = this.root.querySelector("time")!
    const date = new Date(s.sampled_at_ms)
    time.dateTime = date.toISOString()
    time.textContent = date.toLocaleTimeString("zh-CN", {hour12: false})
  }
}

type Point = { time: number, value: number }

function chart(points: Point[], range?: [number, number]) {
  const first = points[0].time
  const duration = Math.max(1, points.at(-1)!.time - first)
  const [low, high] = range ?? [0, 100]
  const span = Math.max(0.001, high - low)
  const path = points.map(({time, value}, i) => {
    const move = !i || time - points[i - 1].time > 2500
    const x = (time - first) * 300 / duration
    const y = 54 - (value - low) * 48 / span
    return `${move ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}${move ? "h0" : ""}`
  }).join(" ")
  return `<svg viewBox="-2 0 304 60" preserveAspectRatio="none" fill="none" aria-hidden="true">
    <line x1="0" y1="6" x2="300" y2="6" stroke="var(--dx-grid, rgba(15, 23, 42, 0.06))" stroke-width="1" vector-effect="non-scaling-stroke"/>
    <line x1="0" y1="30" x2="300" y2="30" stroke="var(--dx-grid, rgba(15, 23, 42, 0.06))" stroke-width="1" vector-effect="non-scaling-stroke"/>
    <line x1="0" y1="54" x2="300" y2="54" stroke="var(--dx-grid, rgba(15, 23, 42, 0.06))" stroke-width="1" vector-effect="non-scaling-stroke"/>
    <path d="${path}" stroke="currentColor" stroke-width="1.75" vector-effect="non-scaling-stroke"
      stroke-linejoin="round" stroke-linecap="round"/>
  </svg>`
}

interface Service {
  name: string
  group: string
  cpu_us: number | null
  bytes: number | null
  file: number | null
}

interface Profile {
  cores: number
  elapsed_us: number | null
  services: Service[]
}

function validProfile(p?: Profile): p is Profile {
  const counter = (n: number | null) => n === null || (Number.isSafeInteger(n) && n >= 0)
  return !!p && Number.isSafeInteger(p.cores) && p.cores > 0 && counter(p.elapsed_us)
    && Array.isArray(p.services) && p.services.length > 0 && p.services.length <= 64
    && (p.elapsed_us === null || p.elapsed_us >= 200000 && p.elapsed_us <= 5000000)
    && p.services.every(s => s && typeof s.name === "string" && s.name.length && typeof s.group === "string" && s.group.length
      && counter(s.bytes) && counter(s.file) && counter(s.cpu_us)
      && (s.cpu_us === null || p.elapsed_us !== null && s.cpu_us <= p.elapsed_us * p.cores))
    && new Set(p.services.map(s => s.name)).size === p.services.length
}

type Frame = { time: number, cpu: number, ram: number, profile?: Profile }
type Period = "live" | "mean" | "peak"

// Sum a complete group at each instant before reducing across time.
function measure(frames: Frame[], indices: number[], memory: boolean, period: Period) {
  let count = 0, weight = 0, total = 0, cache: number | null = 0, micros = 0
  let peak = -1, peakCache: number | null = null
  for (const {profile} of frames) {
    if (!profile) continue
    const rows = indices.map(i => profile.services[i])
    const duration = memory ? 1 : profile.elapsed_us
    if (!duration || rows.some(s => (memory ? s.bytes : s.cpu_us) === null)) continue
    const sum = rows.reduce((v, s) => v + (memory ? s.bytes! : s.cpu_us!), 0)
    const value = memory ? sum / 2 ** 20 : sum * 100 / duration / profile.cores
    const file = !memory || rows.some(s => s.file === null || s.file > s.bytes!)
      ? null : rows.reduce((v, s) => v + s.file!, 0) / 2 ** 20
    if (value > peak) {
      peak = value
      peakCache = file
    }
    count++
    total += value * duration
    weight += duration
    cache = cache === null || file === null ? null : cache + file
    if (!memory) micros += sum
  }
  const value = !count ? null : period === "peak" ? peak : total / weight
  const file = period === "peak" ? peakCache : !count || cache === null ? null : cache / count
  return {value, extra: !count ? null : memory ? file : micros / 1000, count}
}

type Reading = ReturnType<typeof measure> & { name: string }
function descending(a: Reading, b: Reading) { return (b.value ?? -1) - (a.value ?? -1) }

const analysisStyle = `
  *, *::before, *::after { box-sizing: border-box }
  :host {
    display: block;
    border-top: 1px solid var(--dx-border, rgba(15, 23, 42, 0.08));
    padding: 16px;
    background: var(--dx-surface-subtle, #fafafb);
    color: var(--dx-text, #141517);
    font-family: var(--dx-font-sans, system-ui, sans-serif);
    font-variant-numeric: tabular-nums;
    overflow-anchor: none;
    overflow-wrap: anywhere;
  }
  :host([hidden]), [hidden] { display: none !important }
  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px 12px;
    flex-wrap: wrap;
    margin-bottom: 14px;
  }
  .toolbar-left {
    display: flex;
    align-items: center;
    gap: 8px 10px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .seg {
    display: inline-flex;
    align-items: center;
    background: var(--dx-track, #eeeff1);
    padding: 2px;
    border-radius: 8px;
    gap: 2px;
    max-width: 100%;
  }
  .seg button {
    border: 0;
    background: transparent;
    color: var(--dx-text-secondary, #4c515a);
    font-family: inherit;
    font-size: 12px;
    font-weight: 400;
    height: 26px;
    padding: 0 10px;
    border-radius: 6px;
    cursor: pointer;
    white-space: nowrap;
    -webkit-tap-highlight-color: transparent;
  }
  @media (hover: hover) {
    .seg button:hover {
      color: var(--dx-text, #141517);
    }
  }
  .seg button[aria-pressed="true"] {
    background: var(--dx-surface, #ffffff);
    color: var(--dx-text, #141517);
    font-weight: 500;
    box-shadow: var(--dx-shadow-seg, 0 1px 2px rgba(15, 23, 42, 0.07));
  }
  :focus-visible {
    outline: 2px solid var(--dx-accent, #255c99);
    outline-offset: 2px;
  }
  .check-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--dx-text-secondary, #4c515a);
    cursor: pointer;
    user-select: none;
    min-height: 28px;
    -webkit-tap-highlight-color: transparent;
  }
  .check-label input {
    margin: 0;
    width: 15px;
    height: 15px;
    accent-color: var(--dx-accent, #255c99);
    cursor: pointer;
  }
  footer {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 12px;
    margin-bottom: 8px;
    font-size: 12px;
    font-family: var(--dx-font-mono, ui-monospace, monospace);
    font-variant-numeric: tabular-nums;
    color: var(--dx-text-muted, #767c87);
  }
  footer .primary {
    color: var(--dx-text-secondary, #4c515a);
    font-weight: 500;
  }
  .coverage {
    margin-left: auto;
  }
  .trend {
    height: 58px;
    padding: 5px 8px;
    margin-bottom: 14px;
    background: var(--dx-surface, #ffffff);
    border: 1px solid var(--dx-border, rgba(15, 23, 42, 0.08));
    border-radius: 8px;
    color: var(--dx-accent, #255c99);
    display: flex;
    align-items: center;
  }
  .trend.empty {
    font-size: 12px;
    color: var(--dx-text-muted, #767c87);
    justify-content: center;
  }
  .trend svg {
    width: 100%;
    height: 100%;
    display: block;
  }
  .row {
    display: grid;
    grid-template-columns: minmax(150px, 1fr) 2.6fr 88px 88px;
    align-items: center;
    gap: 12px;
    min-height: 36px;
    border-bottom: 1px solid var(--dx-border, rgba(15, 23, 42, 0.08));
    font-size: 13px;
  }
  .row.head {
    min-height: 26px;
    padding-bottom: 6px;
    font-size: 11px;
    font-weight: 500;
    color: var(--dx-text-muted, #767c87);
  }
  .head .key {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    color: var(--dx-text-muted, #767c87);
    font-weight: 400;
  }
  .legend-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
  }
  .swatch {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 2px;
    flex-shrink: 0;
  }
  .swatch-main { background: var(--dx-bar-fill, #33679e) }
  .swatch-cache { background: var(--dx-bar-cache, #b9cde2) }
  .group {
    font-weight: 500;
    color: var(--dx-text, #141517);
  }
  .group button {
    width: 100%;
    padding: 4px 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 34px;
    -webkit-tap-highlight-color: transparent;
  }
  @media (hover: hover) {
    .group button:hover {
      color: var(--dx-accent, #255c99);
    }
  }
  .group button::before {
    content: "";
    width: 5px;
    height: 5px;
    flex: none;
    border: solid var(--dx-text-muted, #767c87);
    border-width: 0 1.5px 1.5px 0;
    transform: rotate(-45deg);
    margin-left: 2px;
  }
  .group button[aria-expanded="true"]::before {
    transform: rotate(45deg);
    margin-bottom: 2px;
    border-color: var(--dx-accent, #255c99);
  }
  .group button span {
    min-width: 0;
    flex: 1;
  }
  .name {
    color: var(--dx-text, #141517);
    min-width: 0;
  }
  .child .name {
    padding-left: 18px;
    color: var(--dx-text-secondary, #4c515a);
  }
  .name small, .group button small {
    margin-left: 6px;
    font-weight: 400;
    white-space: nowrap;
    font-size: 11px;
    font-family: var(--dx-font-mono, ui-monospace, monospace);
    color: var(--dx-text-muted, #767c87);
  }
  small:empty { display: none }
  .row > :nth-last-child(-n+2) {
    text-align: right;
  }
  .num {
    font-family: var(--dx-font-mono, ui-monospace, monospace);
    font-variant-numeric: tabular-nums;
    font-size: 13px;
    color: var(--dx-text, #141517);
  }
  .row > .num:last-child {
    color: var(--dx-text-muted, #767c87);
  }
  .track {
    display: flex;
    height: 6px;
    background: var(--dx-track, #eeeff1);
    overflow: hidden;
    border-radius: 99px;
  }
  .child .track {
    height: 5px;
  }
  .track i {
    display: block;
    height: 100%;
    background: var(--dx-bar-fill, #33679e);
  }
  .track i + i {
    background: var(--dx-bar-cache, #b9cde2);
  }
  #rows > div:last-child > .row:last-child,
  #rows > div:last-child > div:not([hidden]) > .row:last-child,
  #rows > .row.plain:last-child {
    border-bottom: none;
  }
  .notes {
    display: block;
    padding-top: 10px;
    font-size: 12px;
    color: var(--dx-text-muted, #767c87);
  }
  .notes.stale {
    color: var(--dx-c-error, #c23934);
    font-weight: 500;
  }
  @media (max-width: 650px) {
    :host {
      padding: 12px;
    }
    .toolbar {
      gap: 8px;
      margin-bottom: 12px;
    }
    .toolbar-left {
      width: 100%;
      gap: 8px;
    }
    .seg button {
      padding: 0 8px;
      height: 28px;
      font-size: 12px;
    }
    .row {
      grid-template-columns: minmax(0, 1fr) 68px 72px;
      gap: 4px 8px;
      font-size: 13px;
      padding: 6px 0;
      min-height: 36px;
    }
    .row.head {
      min-height: 24px;
      padding: 0 0 6px;
      font-size: 11px;
    }
    .head > :nth-child(2) {
      display: none;
    }
    .track {
      grid-column: 1 / -1;
      grid-row: 2;
      height: 6px;
    }
    .child .track {
      height: 5px;
    }
    .group button {
      min-height: 32px;
      padding: 2px 0;
    }
    .coverage {
      width: 100%;
      margin-left: 0;
    }
    footer {
      gap: 2px 10px;
      font-size: 11px;
    }
    .trend {
      height: 52px;
      margin-bottom: 12px;
    }
    .notes {
      font-size: 11px;
    }
  }
`

class Analysis {
  element = document.createElement("section")
  root = this.element.attachShadow({mode: "open"})
  owner?: Metric
  memory = false
  period: Period = "live"
  groups = new Map<string, HTMLElement>()
  timer?: number

  constructor() {
    this.element.hidden = true
    this.element.slot = "drawer"
    this.element.setAttribute("aria-label", "服务资源分析")
    this.root.innerHTML = `<style>${analysisStyle}</style>
      <div class="toolbar">
        <div class="toolbar-left">
          <nav class="seg" aria-label="资源"><button type="button">CPU</button><button type="button">内存</button></nav>
          <nav class="seg" aria-label="时间"><button type="button">实时</button><button type="button">近 60 秒平均</button><button type="button">近 60 秒峰值</button></nav>
        </div>
        <label class="check-label"><input type="checkbox" checked><span>按用途分组</span></label>
      </div>
      <footer></footer><div class="trend"></div>
      <div class="row head"><span>已配置服务</span><span class="key"></span><span></span><span></span></div>
      <div id="rows"></div><small class="notes"></small>`
    this.root.querySelectorAll<HTMLButtonElement>("nav button").forEach((button, i) => {
      button.onclick = () => {
        if (i < 2) {
          this.memory = i === 1
          this.syncOwnerForMetric(this.memory)
        } else {
          this.period = (["live", "mean", "peak"] as const)[i - 2]
        }
        this.render()
      }
    })
    this.root.querySelector("input")!.onchange = () => this.render()
  }

  syncOwnerForMetric(memory: boolean) {
    const parent = this.element.parentElement
    if (!parent || !this.owner) return
    const peer = Array.from(parent.children).find(
      (el): el is Metric => el instanceof Metric && el.instance === this.owner!.instance && el.memory === memory
    )
    if (!peer || peer === this.owner || !peer.points.length) return
    const prev = this.owner
    this.owner = peer
    prev.setOpen(false)
    peer.setOpen(true)
  }

  close() {
    clearTimeout(this.timer)
    this.owner = undefined
    this.element.hidden = true
  }

  renderTrend(frames: Frame[], legacy: boolean) {
    const footer = this.root.querySelector<HTMLElement>("footer")!
    const trend = this.root.querySelector<HTMLElement>(".trend")!
    if (!frames.length) {
      footer.hidden = true
      trend.classList.add("empty")
      trend.textContent = "等待采样"
      return
    }
    const points = frames.map(f => ({time: f.time, value: this.memory ? f.ram : f.cpu}))
    const mean = points.reduce((a, p) => a + p.value, 0) / points.length
    const peak = Math.max(...points.map(p => p.value))
    const low = legacy ? 0 : Math.max(0, Math.floor(Math.min(...points.map(p => p.value)) / 5) * 5 - 5)
    const high = legacy ? 100 : Math.min(100, Math.ceil(peak / 5) * 5 + 5)
    const span = ((points.at(-1)!.time - points[0].time) / 1000).toFixed(1)
    const gap = frames.some((f, i) => i && f.time - frames[i - 1].time > 2500)
    footer.hidden = false
    footer.innerHTML = `<span class="primary">整机${this.memory ? "内存" : " CPU"} · ${points.at(-1)!.value.toFixed(1)}%</span>
      <span>均值 ${mean.toFixed(1)}%</span><span>峰值 ${peak.toFixed(1)}%</span>
      <span class="coverage">${span} 秒 · ${frames.length} 次${gap ? " · 有间断" : ""} · 纵轴 ${low}–${high}%</span>`
    if (points.length > 1) {
      trend.classList.remove("empty")
      trend.innerHTML = chart(points, [low, high])
    } else {
      trend.classList.add("empty")
      trend.textContent = "正在积累样本"
    }
  }

  render() {
    if (!this.owner) return
    const frames = this.owner.points
    const latest = frames.at(-1)
    const hasSchema = Boolean(this.owner.schema)
    const toolbar = this.root.querySelector<HTMLElement>(".toolbar")!
    const head = this.root.querySelector<HTMLElement>(".head")!
    const list = this.root.querySelector<HTMLElement>("#rows")!
    const notes = this.root.querySelector<HTMLElement>(".notes")!

    clearTimeout(this.timer)
    notes.classList.remove("stale")

    if (!hasSchema) {
      toolbar.hidden = true
      head.hidden = true
      list.hidden = true
      notes.hidden = true
      this.renderTrend(frames, true)
      return
    }

    toolbar.hidden = false
    head.hidden = false
    notes.hidden = false

    if (!latest) {
      list.hidden = true
      this.renderTrend([], false)
      notes.textContent = "等待采样"
      return
    }

    const profile = latest.profile
    const memory = this.memory
    const grouped = this.root.querySelector("input")!.checked
    const selection = ["live", "mean", "peak"].indexOf(this.period)
    this.root.querySelectorAll<HTMLButtonElement>("nav button").forEach((b, i) =>
      b.setAttribute("aria-pressed", String(i < 2 ? i === Number(memory) : i === selection + 2)))
    this.renderTrend(frames, false)
    head.children[1].innerHTML = memory
      ? '<span class="legend-item"><span class="swatch swatch-main"></span>常规占用</span><span class="legend-item"><span class="swatch swatch-cache"></span>已含文件缓存</span>'
      : "占用分布"
    head.children[1].classList.toggle("key", memory)
    head.children[2].textContent = memory ? "总 MiB" : "占整机"
    head.children[3].textContent = memory ? "缓存 MiB" : "累计 ms"

    const stale = () => {
      notes.classList.add("stale")
      notes.textContent = "采样已过期 · 显示上次结果"
    }
    this.timer = window.setTimeout(stale, Math.max(0, latest.time + 5000 - Date.now()))
    if (!profile) {
      list.hidden = true
      notes.textContent = "服务采样不可用"
      return
    }
    list.hidden = false
    // A CPU delta spans an interval. Exclude intervals crossing the left edge.
    const samples = this.period === "live" ? [latest] : memory ? frames :
      frames.filter(f => latest.time - f.time + (f.profile?.elapsed_us ?? 0) / 1000 <= 60000)
    const duration = samples.reduce((sum, f) => sum + (f.profile?.elapsed_us ?? 0), 0)
    if (!memory && this.period !== "live") {
      this.root.querySelector(".coverage")!.textContent += " · CPU 区间 " + (duration / 1e6).toFixed(1) + " 秒"
    }
    const members = new Map<string, number[]>()
    const services = profile.services.map(({name, group}, i) => {
      if (!members.has(group)) members.set(group, [])
      members.get(group)!.push(i)
      return {name, ...measure(samples, [i], memory, this.period)}
    })
    const top = grouped ? Array.from(members, ([name, indices]) =>
      ({name, ...measure(samples, indices, memory, this.period)})) : services
    const max = Math.max(0, ...[...services, ...top].map(row => row.value ?? 0))
    this.renderRows(services, top, members, grouped, max, samples.length)
    const partial = services.some(s => s.count < samples.length)
    notes.textContent = (partial ? "部分缺样，分组仅计齐全时点。" : "") +
      (memory ? "浅色为已含文件缓存，异常或缺失显示 —。" :
        `${profile.cores} 核合计 100%，累计为所选时段有效 CPU 时间。`) +
      "仅列已配置服务。"
  }

  renderRows(services: Reading[], top: Reading[], members: Map<string, number[]>, grouped: boolean, max: number, count: number) {
    const memory = this.memory
    const list = this.root.querySelector<HTMLElement>("#rows")!
    const format = (n: number | null, digits: number) => n === null ? "—"
      : n > 0 && n < 10 ** -digits ? "<" + (10 ** -digits).toFixed(digits) : n.toFixed(digits)
    const row = (r: Reading, kind: string, existing?: HTMLElement) => {
      const el = existing ?? document.createElement("div")
      if (!existing) {
        el.className = "row " + kind
        el.innerHTML = (kind === "group" ? '<button type="button"></button>' : '<span class="name"></span>') +
          '<div class="track" aria-hidden="true"><i></i><i></i></div><span class="num"></span><span class="num"></span>'
        const name = document.createElement("span")
        name.textContent = r.name
        el.children[0].append(name, document.createElement("small"))
      }
      const file = memory ? r.extra ?? 0 : 0
      const bars = el.querySelectorAll("i")
      bars[0].style.width = (max ? Math.max(0, ((r.value ?? 0) - file) * 100 / max) : 0) + "%"
      bars[1].style.width = (max ? Math.max(0, file * 100 / max) : 0) + "%"
      el.children[2].textContent = format(r.value, memory ? 1 : 2) + (!memory && r.value !== null ? "%" : "")
      el.children[3].textContent = format(r.extra, 1)
      el.querySelector("small")!.textContent = count > 1 && r.count < count ? r.count + "/" + count : ""
      return el
    }
    // Keep the actual controls alive when rankings change.
    const blocks = top.sort(descending).map(r => {
      if (!grouped) return row(r, "plain")
      let block = this.groups.get(r.name)
      if (!block) {
        block = document.createElement("div")
        block.append(row(r, "group"), document.createElement("div"))
        const toggle = block.querySelector("button")!
        toggle.setAttribute("aria-expanded", String(this.groups.size < 2))
        toggle.onclick = () => {
          toggle.setAttribute("aria-expanded", String(toggle.getAttribute("aria-expanded") !== "true"))
          this.render()
        }
        this.groups.set(r.name, block)
      }
      row(r, "group", block.firstElementChild as HTMLElement)
      const children = block.lastElementChild as HTMLElement
      children.hidden = block.querySelector("button")!.getAttribute("aria-expanded") !== "true"
      if (!children.hidden) children.replaceChildren(...members.get(r.name)!.map(i => services[i])
        .sort(descending).map(s => row(s, "child")))
      return block
    })
    // Reorder siblings around the focused group without detaching its button.
    const active = blocks.find(b => b.contains(this.root.activeElement))
    for (const child of Array.from(list.children)) {
      if (!blocks.includes(child as HTMLElement)) child.remove()
    }
    let before: HTMLElement | null = null
    for (const block of blocks.reverse()) {
      if (block !== active && (block.parentElement !== list || block.nextSibling !== before)) {
        list.insertBefore(block, before)
      }
      before = block
    }
  }
}

class Metric extends HTMLElement {
  config!: { title?: string }
  instance!: string
  points: Frame[] = []
  analysis?: Analysis
  schema = ""
  hostName = ""
  root = this.attachShadow({mode: "open"})
  mounted = false

  get memory() { return false }

  setOpen(open: boolean) {
    const details = this.root.querySelector("details")
    if (details && details.open !== open) details.open = open
  }

  connectedCallback() {
    if (!this.mounted) {
      this.mounted = true
      this.root.innerHTML = `<style>${common}
        :host { display: inline-block; max-width: 100% }
        details { display: block; max-width: 100% }
        summary {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          min-height: 36px;
          padding: 6px 10px;
          border-radius: 8px;
          border: 1px solid transparent;
          background: transparent;
          color: var(--dx-text, #141517);
          cursor: pointer;
          list-style: none;
          user-select: none;
          max-width: 100%;
          -webkit-tap-highlight-color: transparent;
        }
        summary::-webkit-details-marker { display: none }
        @media (hover: hover) {
          summary:hover { background: var(--dx-hover, #f3f4f6) }
        }
        details[open] > summary {
          background: var(--dx-accent-soft, rgba(37, 92, 153, 0.08));
          border-color: var(--dx-border-strong, rgba(15, 23, 42, 0.14));
        }
        summary:focus-visible {
          outline: 2px solid var(--dx-accent, #255c99);
          outline-offset: 2px;
        }
        .label {
          font-size: 12px;
          font-weight: 400;
          color: var(--dx-text-muted, #767c87);
          white-space: nowrap;
        }
        .mini-bar {
          width: 40px;
          height: 4px;
          border-radius: 99px;
          background: var(--dx-track, #eeeff1);
          overflow: hidden;
          flex-shrink: 0;
        }
        .mini-fill {
          display: block;
          height: 100%;
          width: 0%;
          border-radius: 99px;
          background: var(--dx-bar-fill, #33679e);
        }
        strong {
          font-family: var(--dx-font-mono, ui-monospace, monospace);
          font-variant-numeric: tabular-nums;
          font-size: 14px;
          font-weight: 500;
          line-height: 1.2;
          color: var(--dx-text, #141517);
          white-space: nowrap;
        }
        .capacity {
          font-family: var(--dx-font-mono, ui-monospace, monospace);
          font-variant-numeric: tabular-nums;
          font-size: 12px;
          color: var(--dx-text-muted, #767c87);
          white-space: nowrap;
        }
        .chevron {
          display: block;
          width: 12px;
          height: 12px;
          color: var(--dx-text-muted, #767c87);
          flex-shrink: 0;
        }
        details[open] > summary .chevron {
          transform: rotate(180deg);
          color: var(--dx-accent, #255c99);
        }
        @media (max-width: 420px) {
          summary {
            padding: 6px 8px;
            gap: 6px;
            min-height: 38px;
            flex-wrap: wrap;
          }
          .mini-bar { width: 28px }
          strong { font-size: 13px }
          .capacity { font-size: 11px }
        }
      </style>
      <details>
        <summary>
          <b class="label"></b>
          <span class="mini-bar" aria-hidden="true"><span class="mini-fill"></span></span>
          <strong>—</strong>
          ${this.memory ? '<span class="capacity">— / — GiB</span>' : ""}
          <svg class="chevron" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5L6 7.5L9 4.5"/></svg>
        </summary>
      </details>`
      const title = this.config.title || (this.memory ? "内存" : "CPU")
      this.root.querySelector(".label")!.textContent = title
      this.root.querySelector("summary")!.title = `${this.instance} · ${title} 最近 60 秒`
      this.root.querySelector("details")!.ontoggle = () => this.renderHistory()
    }
    dockIntoCard(this, this.instance, "metric")
  }

  ensureAnalysis(): Analysis {
    if (this.analysis) return this.analysis
    const card = this.parentElement
    const peers = card
      ? Array.from(card.children).filter((el): el is Metric => el instanceof Metric && el.instance === this.instance)
      : [this]
    const existing = peers.find(p => p.analysis)?.analysis
    const analysis = existing ?? new Analysis()
    for (const peer of peers) peer.analysis = analysis
    if (!existing) {
      if (card?.dataset.systemInstance === this.instance) card.append(analysis.element)
      else this.after(analysis.element)
    }
    return analysis
  }

  renderHistory() {
    const open = this.root.querySelector("details")!.open
    if (!open) {
      if (this.analysis?.owner === this) this.analysis.close()
      return
    }
    const panel = this.ensureAnalysis()
    if (panel.owner !== this) {
      const prev = panel.owner
      panel.owner = this
      panel.memory = this.memory
      panel.element.hidden = false
      prev?.setOpen(false)
    }
    panel.render()
  }

  set data(s: Snapshot) {
    validate(s)
    const value = this.memory ? s.memory_used_bytes / s.memory_total_bytes * 100 : s.cpu_percent
    const time = s.sampled_at_ms
    if (this.hostName !== s.host) this.points = []
    this.hostName = s.host
    if (time <= (this.points.at(-1)?.time ?? 0)) return
    this.points = this.points.filter(p => time - p.time <= 60000)
    const profile = validProfile(s.profile) ? s.profile : undefined
    if (profile) {
      const schema = JSON.stringify([profile.cores, ...profile.services.map(r => [r.group, r.name])])
      if (this.schema && schema !== this.schema) {
        this.points = []
        if (this.analysis?.owner === this) this.analysis.groups.clear()
      }
      this.schema = schema
    }
    this.points.push({time, cpu: s.cpu_percent, ram: s.memory_used_bytes / s.memory_total_bytes * 100, profile})
    this.root.querySelector("strong")!.textContent = value.toFixed(1) + "%"
    this.root.querySelector<HTMLElement>(".mini-fill")!.style.width = `${Math.min(100, Math.max(0, value)).toFixed(1)}%`
    if (this.memory) {
      const gib = (bytes: number) => (bytes / 2 ** 30).toFixed(2)
      this.root.querySelector(".capacity")!.textContent =
        `${gib(s.memory_used_bytes)} / ${gib(s.memory_total_bytes)} GiB`
    }
    this.renderHistory()
  }
}

customElements.define("system-overview", Overview)
customElements.define("system-cpu", Metric)
customElements.define("system-memory", class extends Metric { get memory() { return true } })
