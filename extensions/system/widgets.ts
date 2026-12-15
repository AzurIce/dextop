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

function chart(points: Point[], range?: [number, number]) {
  const first = points[0].time
  const duration = points.at(-1)!.time - first
  const [low, high] = range ?? [0,100]
  const path = points.map(({time, value}, i) => {
    const move = !i || time - points[i-1].time > 2500
    const x = (time - first) * 300 / duration
    const y = 58 - (value-low) * 56 / (high-low)
    return `${move ? "M" : "L"}${x} ${y}${move ? "h0" : ""}`
  }).join(" ")
  return `${!range ? `<div>近 ${Math.ceil(duration / 1000)} 秒 · ${points.length} 次</div>` : ""}
  <svg viewBox="-2 0 304 60" preserveAspectRatio="none" fill="none" aria-hidden="true">
    <path d="${path}" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"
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
      && (s.cpu_us === null || p.elapsed_us !== null && s.cpu_us <= p.elapsed_us*p.cores))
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
    const sum = rows.reduce((v,s) => v + (memory ? s.bytes! : s.cpu_us!), 0)
    const value = memory ? sum / 2**20 : sum * 100 / duration / profile.cores
    const file = !memory || rows.some(s => s.file === null || s.file > s.bytes!)
      ? null : rows.reduce((v,s) => v + s.file!, 0) / 2**20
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

type Reading = ReturnType<typeof measure> & {name: string}
function descending(a: Reading, b: Reading) { return (b.value ?? -1) - (a.value ?? -1) }

const analysisStyle = `
  :host { display:block; --panel-columns:1/-1; border-top:1px solid #32383e; padding-top:8px;
    overflow-anchor:none; overflow-wrap:anywhere; --accent:#59c5b0; --dim:#acb5bd }
  :host([hidden]), [hidden] { display:none }
  .toolbar, nav, label, footer { display:flex; align-items:center; flex-wrap:wrap }
  .toolbar { gap:4px 18px }
  nav { gap:4px }
  button, label { cursor:pointer; font:inherit; min-height:40px; color:inherit }
  button { background:none; border:0; padding:0 10px; text-align:left }
  button:hover { color:var(--accent) }
  button[aria-pressed=true] { color:var(--accent); box-shadow:inset 0 -2px }
  :focus-visible { outline:2px solid var(--accent); outline-offset:1px }
  label { margin-left:auto; gap:6px }
  input { margin:0; width:16px; height:16px; accent-color:var(--accent) }
  small, footer, .head { font-size:13px; color:var(--dim) }
  footer { gap:0 16px; min-height:28px }
  .trend { height:52px; color:var(--accent); border-block:1px solid #293036 }
  .coverage { margin-left:auto }
  .head .key { color:var(--dim) }
  .head .key::before { content:""; display:inline-block; background:#a9e5da; width:10px; height:8px; margin-right:6px }
  .name small, button small { margin-left:5px; font-weight:400; white-space:nowrap; font-size:12px }
  .group button { flex-wrap:wrap }
  small:empty { display:none }
  .group button span { min-width:0; flex:1 }
  .stale { font-weight:600 }
  svg { width:100%; height:100%; display:block }
  .row { display:grid; grid-template-columns:minmax(150px,1fr) 3fr 92px 92px;
    align-items:center; gap:12px; min-height:37px; border-bottom:1px solid #252b30 }
  .group { font-weight:600; border-color:#384046 }
  .group button { width:100%; padding:0; display:flex; align-items:center; gap:8px; font-weight:inherit }
  .group button::before { content:""; width:6px; height:6px; flex:none;
    border:solid currentColor; border-width:0 1px 1px 0; transform:rotate(-45deg); margin-left:2px }
  .group button[aria-expanded=true]::before { transform:rotate(45deg); margin-bottom:4px }
  .child .name { padding-left:17px }
  .row>:nth-last-child(-n+2) { text-align:right }
  .num { font:14px ui-monospace,monospace }
  .track { display:flex; height:10px; background:#262e33; overflow:hidden; border-radius:2px }
  .child .track { height:7px }
  i { display:block; background:var(--accent) }
  i+i { background:#a9e5da }
  .notes { display:block; padding:8px 0 }
  .stale { color:#ffb381 }
  @media(max-width:650px) {
    .toolbar { gap:0 6px; font-size:13px }
    nav+nav { order:3; width:100%; justify-content:space-between }
    button { padding:0 8px; min-height:42px }
    .row { grid-template-columns:minmax(0,1fr) 66px 74px; gap:3px 6px; font-size:13px;
      padding:4px 0; min-height:35px }
    .row.head { min-height:25px; font-size:12px }
    .track { grid-column:1/-1; grid-row:2; height:7px }
    .child .track { height:5px }
    .group button { min-height:36px }
    .coverage { width:100%; margin:0 0 5px }
    .head>:nth-child(2) { display:none }
    footer { gap:0 8px; font-size:12px }
    .notes { font-size:12px }
  }
`

class Analysis {
  element = document.createElement("section")
  root = this.element.attachShadow({mode:"open"})
  owner?: Metric
  memory = false
  period: Period = "live"
  groups = new Map<string, HTMLElement>()
  timer?: number

  constructor() {
    this.element.hidden = true
    this.element.setAttribute("aria-label","服务资源分析")
    this.root.innerHTML = `<style>${analysisStyle}</style>
      <div class="toolbar">
        <nav aria-label="资源"><button>CPU</button><button>内存</button></nav>
        <nav aria-label="时间"><button>实时</button><button>近 60 秒平均</button><button>近 60 秒峰值</button></nav>
        <label><input type="checkbox" checked>按用途分组</label>
      </div>
      <footer></footer><div class="trend"></div>
      <div class="row head"><span>已配置服务</span><span class="key"></span><span></span><span></span></div>
      <div id="rows"></div><small class="notes"></small>`
    this.root.querySelectorAll<HTMLButtonElement>("nav button").forEach((button,i) => {
      button.onclick = () => {
        if (i < 2) this.memory = i === 1
        else this.period = (["live","mean","peak"] as const)[i-2]
        this.render()
      }
    })
    this.root.querySelector("input")!.onchange = () => this.render()
  }

  close() {
    clearTimeout(this.timer)
    this.owner = undefined
    this.element.hidden = true
  }

  renderTrend(frames: Frame[]) {
    const points = frames.map(f => ({time:f.time, value:this.memory ? f.ram : f.cpu}))
    const mean = points.reduce((a,p) => a+p.value,0) / points.length
    const peak = Math.max(...points.map(p => p.value))
    const low = Math.max(0,Math.floor(Math.min(...points.map(p => p.value))/5)*5-5)
    const high = Math.min(100,Math.ceil(peak/5)*5+5)
    const span = ((points.at(-1)!.time-points[0].time)/1000).toFixed(1)
    const gap = frames.some((f,i) => i && f.time-frames[i-1].time>2500)
    this.root.querySelector("footer")!.innerHTML = `<span>整机${this.memory ? "内存" : " CPU"} · ${points.at(-1)!.value.toFixed(1)}%</span>
      <span>均值 ${mean.toFixed(1)}%</span><span>峰值 ${peak.toFixed(1)}%</span>
      <span class="coverage">${span} 秒 · ${frames.length} 次${gap ? " · 有间断" : ""} · 纵轴 ${low}–${high}%</span>`
    this.root.querySelector(".trend")!.innerHTML = points.length > 1 ? chart(points,[low,high]) : "正在积累样本"
  }

  render() {
    if (!this.owner) return
    const frames = this.owner.points
    const latest = frames.at(-1)!
    const profile = latest.profile
    const memory = this.memory
    const grouped = this.root.querySelector("input")!.checked
    const selection = ["live","mean","peak"].indexOf(this.period)
    this.root.querySelectorAll<HTMLButtonElement>("nav button").forEach((b,i) =>
      b.setAttribute("aria-pressed", String(i < 2 ? i === Number(memory) : i === selection+2)))
    this.renderTrend(frames)
    const head = this.root.querySelector(".head")!
    head.children[1].textContent = memory ? "已含文件缓存" : ""
    head.children[1].classList.toggle("key", memory)
    head.children[2].textContent = memory ? "总 MiB" : "占整机"
    head.children[3].textContent = memory ? "缓存 MiB" : "累计 ms"
    const list = this.root.querySelector<HTMLElement>("#rows")!
    const notes = this.root.querySelector(".notes")!
    clearTimeout(this.timer)
    const stale = () => {
      notes.classList.add("stale")
      notes.textContent = "采样已过期 · 显示上次结果"
    }
    notes.classList.remove("stale")
    this.timer = window.setTimeout(stale, Math.max(0,latest.time+5000-Date.now()))
    if (!profile) {
      list.hidden = true
      notes.textContent = "服务采样不可用"
      return
    }
    list.hidden = false
    // A CPU delta spans an interval. Exclude intervals crossing the left edge.
    const samples = this.period === "live" ? [latest] : memory ? frames :
      frames.filter(f => latest.time-f.time+(f.profile?.elapsed_us ?? 0)/1000 <= 60000)
    const duration = samples.reduce((sum,f) => sum+(f.profile?.elapsed_us ?? 0),0)
    if (!memory && this.period !== "live") {
      this.root.querySelector(".coverage")!.textContent += " · CPU 区间 " + (duration/1e6).toFixed(1) + " 秒"
    }
    const members = new Map<string,number[]>()
    const services = profile.services.map(({name,group},i) => {
      if (!members.has(group)) members.set(group,[])
      members.get(group)!.push(i)
      return {name,...measure(samples,[i],memory,this.period)}
    })
    const top = grouped ? Array.from(members, ([name,indices]) =>
      ({name,...measure(samples,indices,memory,this.period)})) : services
    const max = Math.max(0,...[...services,...top].map(row => row.value ?? 0))
    this.renderRows(services,top,members,grouped,max,samples.length)
    const partial = services.some(s => s.count < samples.length)
    notes.textContent = (partial ? "部分缺样，分组仅计齐全时点。" : "") +
      (memory ? "浅色为已含文件缓存，异常或缺失显示 —。" :
        `${profile.cores} 核合计 100%，累计为所选时段有效 CPU 时间。`) +
      "仅列已配置服务。"
  }

  renderRows(services:Reading[], top:Reading[], members:Map<string,number[]>, grouped:boolean, max:number, count:number) {
    const memory = this.memory
    const list = this.root.querySelector<HTMLElement>("#rows")!
    const format = (n:number|null, digits:number) => n === null ? "—"
      : n > 0 && n < 10**-digits ? "<" + (10**-digits).toFixed(digits) : n.toFixed(digits)
    const row = (r:Reading, kind:string, existing?:HTMLElement) => {
      const el = existing ?? document.createElement("div")
      if (!existing) {
        el.className = "row " + kind
        el.innerHTML = (kind === "group" ? "<button></button>" : '<span class="name"></span>') +
          '<div class="track" aria-hidden="true"><i></i><i></i></div><span class="num"></span><span class="num"></span>'
        const name = document.createElement("span")
        name.textContent = r.name
        el.children[0].append(name,document.createElement("small"))
      }
      const file = memory ? r.extra ?? 0 : 0
      const bars = el.querySelectorAll("i")
      bars[0].style.width = (max ? ((r.value ?? 0)-file)*100/max : 0)+"%"
      bars[1].style.width = (max ? file*100/max : 0)+"%"
      el.children[2].textContent = format(r.value,memory ? 1 : 2) + (!memory && r.value !== null ? "%" : "")
      el.children[3].textContent = format(r.extra,1)
      el.querySelector("small")!.textContent = count > 1 && r.count < count ? r.count+"/"+count : ""
      return el
    }
    // Keep the actual controls alive when rankings change.
    const blocks = top.sort(descending).map(r => {
      if (!grouped) return row(r,"plain")
      let block = this.groups.get(r.name)
      if (!block) {
        block = document.createElement("div")
        block.append(row(r,"group"),document.createElement("div"))
        const toggle = block.querySelector("button")!
        toggle.setAttribute("aria-expanded",String(this.groups.size < 2))
        toggle.onclick = () => {
          toggle.setAttribute("aria-expanded",String(toggle.getAttribute("aria-expanded") !== "true"))
          this.render()
        }
        this.groups.set(r.name,block)
      }
      row(r,"group",block.firstElementChild as HTMLElement)
      const children = block.lastElementChild as HTMLElement
      children.hidden = block.querySelector("button")!.getAttribute("aria-expanded") !== "true"
      if (!children.hidden) children.replaceChildren(...members.get(r.name)!.map(i => services[i])
        .sort(descending).map(s => row(s,"child")))
      return block
    })
    // Reorder siblings around the focused group without detaching its button.
    const active = blocks.find(b => b.contains(this.root.activeElement))
    for (const child of Array.from(list.children)) {
      if (!blocks.includes(child as HTMLElement)) child.remove()
    }
    let before: HTMLElement|null = null
    for (const block of blocks.reverse()) {
      if (block !== active && (block.parentElement !== list || block.nextSibling !== before)) {
        list.insertBefore(block,before)
      }
      before = block
    }
  }
}

class Metric extends HTMLElement {
  config!: {title?:string}
  instance!: string
  points: Frame[] = []
  analysis?: Analysis
  schema = ""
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
      .history:not(:empty) { margin-top:8px }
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
    if (!this.root.querySelector("details")!.open) {
      if (this.analysis?.owner === this) this.analysis.close()
      return
    }
    if (this.schema || this.analysis?.owner === this) {
      this.root.querySelector(".history")!.replaceChildren()
      if (!this.analysis) {
        // Adjacent CPU and memory widgets for one instance share a full-width detail row.
        const peer = this.memory ? this.previousElementSibling : this.nextElementSibling
        this.analysis = new Analysis()
        if (peer instanceof Metric && peer.instance === this.instance && peer.memory !== this.memory && !peer.analysis) {
          peer.analysis = this.analysis
          const last = this.memory ? this : peer
          last.after(this.analysis.element)
        } else this.after(this.analysis.element)
      }
      const panel = this.analysis
      if (panel.owner !== this) {
        if (panel.owner) panel.owner.root.querySelector("details")!.open = false
        panel.owner = this
        panel.memory = this.memory
        panel.element.hidden = false
      }
      panel.render()
      return
    }
    const history = this.root.querySelector(".history")!
    if (this.points.length < 2) {
      history.textContent = this.points.length ? "正在积累样本" : "等待采样"
      return
    }
    const points = this.points.map(f => ({time:f.time,value:this.memory ? f.ram : f.cpu}))
    const values = points.map(p => p.value)
    const mean = values.reduce((a,b) => a+b) / values.length
    history.innerHTML = chart(points) + `<footer>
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
    const profile = validProfile(s.profile) ? s.profile : undefined
    if (profile) {
      const schema = JSON.stringify([profile.cores,...profile.services.map(r => [r.group,r.name])])
      if (this.schema && schema !== this.schema) {
        this.points = []
        if (this.analysis?.owner === this) this.analysis.groups.clear()
      }
      this.schema = schema
    }
    this.points.push({time, cpu:s.cpu_percent, ram:s.memory_used_bytes / s.memory_total_bytes * 100, profile})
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
