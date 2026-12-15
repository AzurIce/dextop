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
  :host { display:block; min-width:0; overflow-wrap:anywhere }
  small { color:#acb5bd; font-size:13px }
  b,strong { font-weight:600 }
`

class Overview extends HTMLElement {
  instance!: string
  root = this.attachShadow({mode:"open"})
  connectedCallback() {
    this.root.innerHTML = `<style>${common}
      :host { --panel-columns:1/5 }
      b { display:block; font-size:18px; line-height:32px }
      time { white-space:nowrap }
      @media(max-width:760px) {
        :host { --panel-columns:1/-1; display:flex; align-items:center; gap:12px }
        b { font-size:16px }
        small { order:1; margin-left:auto; text-align:right }
      }
    </style>
    <small><span></span> · 采样 <time>—</time></small><b>—</b>`
    this.root.querySelector("span")!.textContent = this.instance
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
  const first = points[0].time
  const duration = points.at(-1)!.time - first
  const path = points.map(({time, value}, i) => {
    const move = !i || time - points[i-1].time > 2500
    const x = (time - first) * 300 / duration
    const y = 58 - value * .56
    return `${move ? "M" : "L"}${x} ${y}${move ? "h0" : ""}`
  }).join(" ")
  return `<div>近 ${Math.ceil(duration / 1000)} 秒 · ${points.length} 次</div>
  <svg viewBox="-2 0 304 60" preserveAspectRatio="none" fill="none" aria-hidden="true">
    <path d="${path}" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"
      stroke-linejoin="round" stroke-linecap="round"/>
  </svg>`
}

class Metric extends HTMLElement {
  config!: {title?:string}
  instance!: string
  points: Point[] = []
  hostName = ""
  root = this.attachShadow({mode:"open"})
  get memory() { return false }
  connectedCallback() {
    this.root.innerHTML = `<style>${common}
      :host { --panel-columns:span ${this.memory ? 5 : 3} }
      summary { display:block; cursor:pointer; list-style:none; min-height:44px }
      summary::-webkit-details-marker { display:none }
      summary:focus-visible { outline:2px solid #59c5b0; outline-offset:3px }
      summary:hover small, details[open] summary small, svg { color:#59c5b0 }
      small { white-space:nowrap; margin-left:10px }
      small::after { content:""; display:inline-block; width:6px; height:6px; margin:0 2px 3px 6px;
        border:solid currentColor; border-width:0 1px 1px 0; transform:rotate(45deg) }
      details[open] small::after { transform:rotate(225deg); margin-bottom:0 }
      .reading { display:flex; flex-wrap:wrap; align-items:baseline; gap:0 12px }
      strong { font-size:24px; line-height:32px }
      .capacity, .history { color:#acb5bd; font-size:13px }
      .history { margin-top:8px }
      @media(max-width:420px) { .capacity { flex-basis:100% } }
      svg { display:block; width:100%; height:60px; border-bottom:1px solid #32383e }
      footer { display:flex; gap:2px 12px; flex-wrap:wrap; margin-top:4px }
      @media(max-width:760px) {
        :host { --panel-columns:span ${this.memory ? 7 : 5} }
        small { font-size:12px; margin-left:6px }
      }
    </style>
    <details>
      <summary>
        <b></b><small>60 秒</small>
        <span class="reading"><strong>—</strong>${this.memory ? '<span class="capacity">— / — GiB</span>' : ""}</span>
      </summary>
      <div class="history"></div>
    </details>`
    const title = this.config.title || (this.memory ? "内存" : "CPU")
    this.root.querySelector("b")!.textContent = title
    this.root.querySelector("summary")!.title = `${this.instance} · ${title} 最近 60 秒`
    this.root.querySelector("details")!.ontoggle = () => this.renderHistory()
  }

  renderHistory() {
    if (!this.root.querySelector("details")!.open) return
    const history = this.root.querySelector(".history")!
    if (this.points.length < 2) {
      history.textContent = this.points.length ? "正在积累样本" : "等待采样"
      return
    }
    const values = this.points.map(p => p.value)
    const mean = values.reduce((a,b) => a+b) / values.length
    history.innerHTML = chart(this.points) + `<footer>
      <span>均值 ${mean.toFixed(1)}%</span><span>峰值 ${Math.max(...values).toFixed(1)}%</span>
    </footer>`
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
    this.root.querySelector("strong")!.textContent = value.toFixed(1) + "%"
    if (this.memory) {
      const gib = (bytes: number) => (bytes / 2**30).toFixed(2)
      this.root.querySelector(".capacity")!.textContent =
        `${gib(s.memory_used_bytes)} / ${gib(s.memory_total_bytes)} GiB`
    }
    this.renderHistory()
  }
}

customElements.define("system-overview", Overview)
customElements.define("system-cpu", Metric)
customElements.define("system-memory", class extends Metric { get memory() { return true } })
