export {}

interface Snapshot {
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

const common = `
  :host { display:block; min-width:0; border:1px solid #273544; border-radius:20px;
    background:#121c29; box-shadow:0 12px 32px #0001; padding:clamp(18px,2.5vw,30px) }
  small { color:#98aabd; font-size:13px }
  svg { display:block; overflow:visible }
  b { font-weight:600 }
`

class Overview extends HTMLElement {
  instance!: string
  root = this.attachShadow({mode:"open"})
  connectedCallback() {
    this.root.innerHTML = `<style>${common}
      :host { grid-column:1/-1; display:flex; gap:16px; align-items:center; padding-block:20px }
      svg { color:#adbed4; padding:12px; background:#1f2d3e; border-radius:14px }
      div { min-width:0; overflow-wrap:anywhere }
      b { display:block; font-size:18px; margin-top:3px }
      div+div { margin-left:auto; text-align:right }
      time { font-size:16px; display:block; margin-top:4px; white-space:nowrap }
      @media(max-width:460px) { svg { display:none } b,time { font-size:14px } }
    </style>
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
      <rect x="2" y="4" width="20" height="13" rx="2"/><path d="M12 17v4M7 21h10"/>
    </svg>
    <div><small></small><b>—</b></div>
    <div><small>最近采样</small><time>—</time></div>`
    this.root.querySelector("small")!.textContent = "主机 · " + this.instance
  }
  set data(s: Snapshot) {
    validate(s)
    this.root.querySelector("b")!.textContent = s.host
    const time = this.root.querySelector("time")!
    const date = new Date(s.sampled_at_ms)
    time.dateTime = date.toISOString()
    time.textContent = date.toLocaleTimeString("zh-CN", {hour12:false})
  }
}

type Point = { time: number, value: number }
function chart(points: Point[]) {
  const last = points.at(-1)!
  const x = (p: Point) => 420 - (last.time - p.time) * 420 / 60000
  const y = (p: Point) => 150 - p.value * 1.5
  let paths = ""
  let line = ""
  let start = 0
  points.forEach((p,i) => {
    if (!i || p.time - points[i-1].time > 2500) {
      start = x(p)
      line = `M${start} ${y(p)}`
    } else line += ` L${x(p)} ${y(p)}`
    if (!points[i+1] || points[i+1].time - p.time > 2500) {
      paths += `<path d="${line} V150 H${start} Z" fill="url(#area)"/>
        <path d="${line}" stroke="currentColor" stroke-width="2.5" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>`
    }
  })
  return `<svg viewBox="0 0 420 150" preserveAspectRatio="none" fill="none" aria-hidden="true">
    <defs><linearGradient id="area" x2="0" y2="1">
      <stop stop-color="currentColor" stop-opacity=".35"/>
      <stop offset="1" stop-color="currentColor" stop-opacity=".02"/>
    </linearGradient></defs>
    <path d="M0 0H420 M0 37.5H420 M0 75H420 M0 112.5H420 M0 150H420" stroke="#304052" stroke-dasharray="4 5"/>
    ${paths}<circle cx="420" cy="${y(last)}" r="4" fill="currentColor"/>
  </svg>`
}

class Metric extends HTMLElement {
  config!: {title?:string}
  points: Point[] = []
  hostName = ""
  root = this.attachShadow({mode:"open"})
  get memory() { return false }
  connectedCallback() {
    const icon = this.memory
      ? '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10v4m4-4v4m4-4v4m4-4v4M7 18v3m5-3v3m5-3v3"/>'
      : '<rect x="5" y="5" width="14" height="14" rx="2"/><path d="M9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3M19 9h3m-3 6h3"/>'
    this.root.innerHTML = `<style>${common}
      :host { --accent:${this.memory ? "#ac9aff" : "#57e3c3"} }
      header, footer, .scale, .reading { display:flex; align-items:center; justify-content:space-between }
      header { justify-content:start; gap:11px; font-size:18px; overflow-wrap:anywhere }
      svg, span { color:var(--accent) }
      span { font:600 12px monospace; margin-left:auto; letter-spacing:.08em }
      .reading { margin:24px 0 32px }
      strong { font-size:clamp(44px,5vw,62px); letter-spacing:-.04em; font-weight:500; line-height:1.15 }
      em { font-style:normal; font-size:24px; margin-left:6px; color:#a8b8cc }
      .ring { transform:rotate(-90deg); width:70px }
      section { display:grid; grid-template-columns:40px 1fr; margin-right:5px; font-size:12px; color:#90a3b8 }
      .axis { display:flex; flex-direction:column; justify-content:space-between; margin:-9px 0 }
      .graph svg { width:100%; height:150px }
      .scale { grid-column:2; margin-top:12px }
      footer { border-top:1px solid #2a3746; margin-top:22px; padding-top:18px; gap:10px }
      footer b { margin-left:7px; font-size:15px }
      @media(max-width:480px) { .graph svg {height:105px} .reading {margin:16px 0 24px}
        .ring {width:54px} footer b {font-size:13px;margin-left:4px} }
    </style>
    <header><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">${icon}</svg>
      <b></b><span>${this.memory?"RAM":"CPU"}</span></header>
    <div class="reading"><div><strong>—</strong><em>%</em><br><small>当前使用率</small></div>
      <svg class="ring" viewBox="0 0 72 72" fill="none" stroke-width="6">
        <circle cx="36" cy="36" r="32" stroke="#273545"/>
        <circle cx="36" cy="36" r="32" pathLength="100" stroke="currentColor" stroke-linecap="round" stroke-dasharray="0 100"/>
      </svg>
    </div>
    <section><div class="axis"><div>100%</div><div>50%</div><div>0%</div></div>
      <div class="graph"></div><div class="scale"><div>60 秒前</div><div>30 秒前</div><div>最新采样</div></div>
    </section>
    <footer></footer>`
    this.root.querySelector("b")!.textContent = this.config.title || (this.memory?"内存":"处理器")
  }

  set data(s: Snapshot) {
    validate(s)
    const value = this.memory ? s.memory_used_bytes / s.memory_total_bytes * 100 : s.cpu_percent
    const time = s.sampled_at_ms
    if (this.hostName !== s.host) this.points = []
    this.hostName = s.host
    if (time <= (this.points.at(-1)?.time ?? 0)) return
    this.points = this.points.filter(p => time - p.time <= 60000)
    this.points.push({time, value})
    this.root.querySelector("strong")!.textContent = value.toFixed(1)
    this.root.querySelector("circle:last-child")!.setAttribute("stroke-dasharray", `${value} 100`)
    this.root.querySelector(".graph")!.innerHTML = chart(this.points)
    const values = this.points.map(p => p.value)
    const gib = (bytes: number) => (bytes / 2**30).toFixed(2) + " GiB"
    const stats = this.memory
      ? [["已用",gib(s.memory_used_bytes)],["总量",gib(s.memory_total_bytes)]]
      : [["平均",(values.reduce((a,b) => a+b)/values.length).toFixed(1)+"%"],["峰值",Math.max(...values).toFixed(1)+"%"]]
    this.root.querySelector("footer")!.innerHTML = stats.map(([name,stat]) =>
      `<div><small>${name}</small><b>${stat}</b></div>`).join("")
  }
}

customElements.define("system-overview", Overview)
customElements.define("system-cpu", Metric)
customElements.define("system-memory", class extends Metric { get memory() { return true } })
