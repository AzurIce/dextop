// Headless Playwright regression for HA Sections dense 12-col grid, toolbar role,
// zero-height-shift edit mode, drag reorder, edge snap resize, keyboard nav, and v2 persistence.
const {chromium} = require("playwright")
const assert = require("node:assert/strict")
const url = "http://127.0.0.1:8080/"

const fixtures = [
  {id: "filters", element: "fixture-filters", role: "toolbar"},
  {id: "trend", title: "指标与趋势", element: "fixture-trend", role: "card", default_span: 12, allowed_spans: [8, 12]},
  {id: "pages", title: "热门页面", element: "fixture-pages", role: "card", default_span: 6, allowed_spans: [4, 6, 12]},
  {id: "referrers", title: "访问来源", element: "fixture-referrers", role: "card", default_span: 6, allowed_spans: [4, 6, 12]},
  {id: "diagnostics", title: "诊断与口径", element: "fixture-diagnostics", role: "card", default_span: 12, allowed_spans: [6, 12]},
]

function defineFixtures() {
  customElements.define("fixture-filters", class extends HTMLElement {
    connectedCallback() {
      if (this.shadowRoot) throw Error("toolbar remounted")
      const root = this.attachShadow({mode: "open"})
      root.innerHTML = `<style>
        :host { display: block; font-family: var(--dx-font-sans); }
        .bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 0 2px; }
        .tabs { display: inline-flex; gap: 4px; border-bottom: 1px solid var(--dx-border); }
        .tab { border: 0; background: transparent; color: var(--dx-text-muted); font: inherit; font-size: 13px; padding: 6px 10px 8px; cursor: pointer; position: relative; }
        .tab.active { color: var(--dx-text); font-weight: 500; }
        .tab.active::after { content: ""; position: absolute; left: 6px; right: 6px; bottom: -1px; height: 2px; background: var(--dx-accent); border-radius: 2px; }
        .seg { display: inline-flex; background: var(--dx-track); padding: 2px; border-radius: 8px; gap: 2px; }
        .seg button { border: 0; background: transparent; color: var(--dx-text-secondary); font: inherit; font-size: 12px; height: 24px; padding: 0 9px; border-radius: 6px; cursor: pointer; }
        .seg button.active { background: var(--dx-surface); color: var(--dx-text); font-weight: 500; }
      </style>
      <div class="bar">
        <div class="tabs">
          <button type="button" class="tab active">全部站点</button>
          <button type="button" class="tab">DB</button>
          <button type="button" class="tab">主站</button>
        </div>
        <div class="seg">
          <button type="button">今日</button>
          <button type="button" class="active">近 7 天</button>
          <button type="button">近 30 天</button>
        </div>
      </div>`
    }
    set data(_) { this.samples = (this.samples || 0) + 1 }
  })

  customElements.define("fixture-trend", class extends HTMLElement {
    static dextopCard = {title: "指标与趋势"}
    connectedCallback() {
      if (this.dataset.dextopInstance !== "analytics" || this.dataset.dextopWidget !== "trend" || this.shadowRoot) {
        throw Error("mount contract")
      }
      const root = this.attachShadow({mode: "open"})
      root.innerHTML = `<style>
        :host { display: block; font-family: var(--dx-font-sans); color: var(--dx-text); }
        .kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); border-bottom: 1px solid var(--dx-border); }
        @container (max-width: 620px) {
          .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        }
        .kpi { padding: 14px 16px; border-right: 1px solid var(--dx-border); }
        .kpi:last-child { border-right: none; }
        .label { font-size: 12px; color: var(--dx-text-muted); }
        .val { font-size: 22px; font-weight: 500; margin-top: 4px; }
        .body { padding: 14px 16px 16px; }
        .head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; font-size: 12px; color: var(--dx-text-secondary); }
        button { border: 0; border-radius: 6px; padding: 4px 8px; background: var(--dx-accent-soft); color: var(--dx-accent); font: inherit; cursor: pointer; }
        svg { width: 100%; height: 140px; display: block; }
      </style>
      <div class="kpis">
        <div class="kpi"><div class="label">HTTP 请求</div><div class="val">44,095</div></div>
        <div class="kpi"><div class="label">浏览量 (PV)</div><div class="val">923</div></div>
        <div class="kpi"><div class="label">日均估算访客</div><div class="val">118.4</div></div>
        <div class="kpi"><div class="label">平均可见时长</div><div class="val">55.4秒</div></div>
      </div>
      <div class="body">
        <div class="head"><span>12-16 今天 · HTTP 请求总量 6,605 次</span><button type="button">全部</button></div>
        <svg viewBox="0 0 680 140" preserveAspectRatio="none">
          <line x1="0" y1="20" x2="680" y2="20" stroke="var(--dx-grid)"/>
          <line x1="0" y1="75" x2="680" y2="75" stroke="var(--dx-grid)"/>
          <line x1="0" y1="130" x2="680" y2="130" stroke="var(--dx-grid)"/>
          <polygon points="0,78 136,46 272,72 408,52 544,40 680,55 680,130 0,130" fill="var(--dx-c-human-fill)"/>
          <polyline fill="none" stroke="var(--dx-c-human)" stroke-width="2" points="0,78 136,46 272,72 408,52 544,40 680,55"/>
        </svg>
      </div>`
      root.querySelector("button").onclick = e => { e.target.textContent = "访客" }
    }
    set data(_) { this.samples = (this.samples || 0) + 1 }
  })

  for (const [tag, title, rows] of [
    ["fixture-pages", "热门页面", [["/items/987.html", "241", 100], ["/", "239", 99], ["/item/123", "151", 63], ["/search", "147", 61]]],
    ["fixture-referrers", "访问来源", [["站内跳转", "459", 100], ["外部来源", "239", 52], ["直接访问", "223", 49], ["来源缺失", "2", 4]]],
  ]) {
    customElements.define(tag, class extends HTMLElement {
      static dextopCard = {title}
      connectedCallback() {
        if (this.shadowRoot) throw Error("list remounted")
        const root = this.attachShadow({mode: "open"})
        root.innerHTML = `<style>
          :host { display: block; padding: 14px 16px; font-family: var(--dx-font-sans); color: var(--dx-text); }
          .head { display: flex; justify-content: space-between; margin-bottom: 10px; font-size: 14px; font-weight: 500; }
          .sub { font-size: 11px; font-weight: 400; color: var(--dx-text-muted); }
          .list { display: flex; flex-direction: column; gap: 4px; }
          .row { position: relative; height: 30px; padding: 0 10px; border-radius: 6px; display: flex; align-items: center; justify-content: space-between; font-size: 12.5px; overflow: hidden; }
          .fill { position: absolute; left: 0; top: 0; bottom: 0; background: var(--dx-accent-bar); }
          span { position: relative; z-index: 1; }
        </style>
        <div class="head"><span>${title}</span><span class="sub">浏览次数</span></div>
        <div class="list">${rows.map(([n, c, w]) => `<div class="row"><div class="fill" style="width:${w}%"></div><span>${n}</span><span>${c}</span></div>`).join("")}</div>`
      }
      set data(_) { this.samples = (this.samples || 0) + 1 }
    })
  }

  customElements.define("fixture-diagnostics", class extends HTMLElement {
    static dextopCard = {title: "诊断与口径"}
    connectedCallback() {
      if (this.shadowRoot) throw Error("diagnostics remounted")
      const root = this.attachShadow({mode: "open"})
      root.innerHTML = `<style>
        :host { display: block; font-family: var(--dx-font-sans); color: var(--dx-text); }
        .row { padding: 11px 16px; display: flex; justify-content: space-between; gap: 10px; font-size: 12.5px; border-bottom: 1px solid var(--dx-border); }
        .row:last-child { border-bottom: none; }
        .muted { color: var(--dx-text-muted); font-size: 12px; }
      </style>
      <div class="row"><strong>HTTP 状态与错误</strong><span class="muted">44,095 次 · 错误 202</span></div>
      <div class="row"><strong>爬虫与异常命中</strong><span class="muted">bot × 12 · crawler × 2,844</span></div>
      <div class="row"><strong>数据说明与判定规则</strong><span class="muted">北京时间按日切分</span></div>`
    }
    set data(_) { this.samples = (this.samples || 0) + 1 }
  })
}

async function run(browser) {
  const page = await browser.newPage({hasTouch: true})
  page.setDefaultTimeout(5000)
  const errors = []
  page.on("pageerror", e => errors.push(e.message))
  page.on("console", e => { if (e.type() === "error") errors.push(e.text()) })

  let calls = 0
  await page.route("**/*", async route => {
    const u = route.request().url()
    if (!u.startsWith(url)) return route.abort()
    if (u.endsWith("api/catalog")) {
      const original = await (await route.fetch()).json()
      const extra = fixtures.map(f => ({
        instance: "analytics",
        extension: "analytics",
        widget: f.id,
        element: f.element,
        module: "/fixture.js",
        query: "overview",
        refresh_ms: 120000,
        full_width: false,
        title: f.title || "筛选栏",
        description: f.role === "toolbar" ? "切换站点与时间范围" : `${f.title} 卡片`,
        role: f.role,
        ...(f.role === "card" ? {default_span: f.default_span, allowed_spans: f.allowed_spans} : {}),
        config_schema: [],
      }))
      return route.fulfill({json: {items: [extra[0], ...original.items, ...extra.slice(1)]}})
    }
    if (u.endsWith("api/layout") && route.request().method() === "GET") {
      const seedDevice = {
        toolbars: [{id: "filters", instance: "analytics", widget: "filters", config: {}}],
        cards: [
          {id: "system-host", instance: "local", widget: "host", span: 12, title: "", config: {}},
          {id: "trend", instance: "analytics", widget: "trend", span: 12, title: "", config: {}},
          {id: "pages", instance: "analytics", widget: "pages", span: 6, title: "", config: {}},
          {id: "referrers", instance: "analytics", widget: "referrers", span: 6, title: "", config: {}},
          {id: "diagnostics", instance: "analytics", widget: "diagnostics", span: 12, title: "", config: {}},
        ],
      }
      return route.fulfill({
        json: {
          version: 3,
          persistence: "browser",
          desktop: seedDevice,
          mobile: seedDevice,
        },
      })
    }
    if (u.endsWith("fixture.js")) {
      return route.fulfill({contentType: "text/javascript", body: "(" + defineFixtures.toString() + ")()"})
    }
    if (u.endsWith("analytics/overview")) {
      calls++
      return route.fulfill({json: {ok: true}})
    }
    if (u.endsWith("local/snapshot")) {
      return route.fulfill({
        json: {
          host: "icexiv-origin",
          sampled_at_ms: Date.now(),
          cpu_percent: 13.6,
          memory_used_bytes: Math.round(1.74 * 2 ** 30),
          memory_total_bytes: 4 * 2 ** 30,
        },
      })
    }
    return route.continue()
  })

  const viewport = width => page.setViewportSize({width, height: width >= 860 ? 820 : 844})
  const edit = page.locator("#edit")
  const save = page.locator("#save")
  const card = id => page.locator(".dx-card").filter({has: page.locator("#" + id)})
  const getState = () => page.locator(".dx-card").evaluateAll(els =>
    els
      .map(el => ({
        id: el.querySelector("[data-dextop-widget]").id,
        order: Number(el.style.order),
        span: Number(el.dataset.span),
      }))
      .sort((a, b) => a.order - b.order)
  )
  const cardHeights = () => page.locator(".dx-card").evaluateAll(els =>
    Object.fromEntries(els.map(el => [el.querySelector("[data-dextop-widget]").id, el.getBoundingClientRect().height]))
  )
  const check = async name => {
    assert(await page.evaluate(() => {
      const boxes = [...document.querySelectorAll(".dx-card")].map(el => el.getBoundingClientRect())
      const noOverflow = document.documentElement.scrollWidth <= innerWidth
      const noOverlap = boxes.every((a, i) => boxes.slice(i + 1).every(b =>
        a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5 || a.right <= b.left + 0.5 || b.right <= a.left + 0.5
      ))
      return noOverflow && noOverlap
    }), `layout check failed for ${name}`)
    if (process.env.SHOTS) {
      await page.screenshot({path: process.env.SHOTS + "/" + name + ".png", fullPage: true, animations: "disabled"})
    }
  }

  // 1. Seed stale legacy v1 layout data to verify smooth ignore
  await viewport(1366)
  await page.addInitScript(() => {
    if (!localStorage.getItem("dextop-layout")) {
      localStorage.setItem("dextop-layout", JSON.stringify({12: [{key: "local/summary", x: 0, row: 0, w: 5, h: 120}]}))
    }
  })

  const response = await page.goto(url)
  assert.match(response.headers()["content-security-policy"], /frame-ancestors .none./)
  assert.match(await page.locator("meta[http-equiv]").getAttribute("content"), /script-src .self./)
  await page.getByText("自动更新中").waitFor()
  assert.equal(calls, 1)

  // 2. Verify toolbar is NOT rendered as a card and has zero edit handles
  assert.equal(await page.locator(".dx-toolbars #filters").count(), 1)
  assert.equal(await page.locator(".dx-grid #filters").count(), 0)
  assert.equal(await page.locator(".dx-card").count(), 5)

  const original = await getState()
  assert.deepEqual(original, [
    {id: "system-host", order: 0, span: 12},
    {id: "trend", order: 1, span: 12},
    {id: "pages", order: 2, span: 6},
    {id: "referrers", order: 3, span: 6},
    {id: "diagnostics", order: 4, span: 12},
  ])

  // 3. Responsive checks across breakpoints
  for (const width of [1366, 860, 390, 320, 260]) {
    await viewport(width)
    await check("grid-view-" + width)
  }

  // Light & dark view mode
  await viewport(1366)
  await page.locator("#theme-toggle").click()
  await check("grid-view-dark")
  await page.locator("#theme-toggle").click()

  // Preserve inner widget state across edits
  const selector = card("trend").locator("fixture-trend button")
  await selector.click()
  assert.equal(await selector.textContent(), "访客")

  // 4. Zero-height-shift edit mode check (EXACTLY 0px height difference for every card!)
  const viewHeights = await cardHeights()
  await edit.click()
  await page.locator(".dx-grid.editing").waitFor()
  const editHeights = await cardHeights()
  for (const id of Object.keys(viewHeights)) {
    assert.equal(
      Math.round((editHeights[id] - viewHeights[id]) * 100) / 100,
      0,
      `card ${id} shifted height in edit mode: view=${viewHeights[id]} edit=${editHeights[id]}`
    )
  }
  assert.equal(await page.locator(".dx-card .move, .dx-card .resize").count(), 0)
  await check("grid-edit-1366")

  // 5. HA Dense Auto-Pack: trend 2/3 (span 8) via pill + pages 1/3 (span 4) via edge drag-to-snap
  await card("trend").locator('.dx-size-btn[data-set-span="8"]').click()
  assert.equal((await getState()).find(s => s.id === "trend").span, 8)

  // Drag right-edge handle of pages left to snap from 6 -> 4
  const pagesEdge = await card("pages").locator(".dx-edge-handle").boundingBox()
  await page.mouse.move(pagesEdge.x + pagesEdge.width / 2, pagesEdge.y + pagesEdge.height / 2)
  await page.mouse.down()
  await page.mouse.move(pagesEdge.x - 220, pagesEdge.y + pagesEdge.height / 2, {steps: 8})
  await page.mouse.up()
  assert.equal((await getState()).find(s => s.id === "pages").span, 4)

  // Verify dense auto-pack: trend (8) and pages (4) are side-by-side on the EXACT same row!
  const trendBox = await card("trend").boundingBox()
  const pagesBox = await card("pages").boundingBox()
  assert(Math.abs(trendBox.y - pagesBox.y) < 1, `trend (${trendBox.y}) and pages (${pagesBox.y}) should share row`)
  assert(pagesBox.x > trendBox.x + trendBox.width, "pages should sit right of trend")

  // Also set diagnostics to 1/2 (6) so referrers (6) + diagnostics (6) share row tightly
  await card("diagnostics").locator('.dx-size-btn[data-set-span="6"]').click()
  await check("grid-split-edit")

  // 6. Drag-and-drop reorder with mouse (drag referrers onto pages)
  const refBox = await card("referrers").boundingBox()
  const targetBox = await card("pages").boundingBox()
  await page.mouse.move(refBox.x + refBox.width / 2, refBox.y + 20)
  await page.mouse.down()
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + 30, {steps: 10})
  await page.locator(".dx-card.drag-over").waitFor()
  await page.mouse.up()
  const afterDrag = await getState()
  assert.equal(afterDrag[2].id, "referrers")

  // 7. Keyboard reorder & span adjustment on pill grip
  const hostGrip = card("system-host").locator(".dx-pill-grip")
  await hostGrip.focus()
  await page.keyboard.press("Shift+ArrowLeft")
  assert.equal((await getState()).find(s => s.id === "system-host").span, 6)
  await page.keyboard.press("ArrowDown")
  assert.equal((await getState())[1].id, "system-host")
  await page.keyboard.press("ArrowUp")
  assert.equal((await getState())[0].id, "system-host")

  const desktopSaved = await getState()
  await save.click()
  await check("grid-split-view")
  assert.equal(await selector.textContent(), "访客")
  assert.equal(calls, 1)

  // Verify v3 storage has no secrets / host names / snapshot data
  const storedRaw = await page.evaluate(() => localStorage.getItem("dextop-layout-v3"))
  assert(storedRaw && !/never-persist|icexiv-origin|snapshot/.test(storedRaw))

  // Reload and confirm desktop layout restored
  await page.reload()
  await card("trend").waitFor()
  assert.deepEqual(await getState(), desktopSaved)

  // Reset -> Undo Reset -> Reset -> Escape cancels
  await edit.click()
  await page.locator("#reset").click()
  assert.deepEqual(await getState(), original)
  await page.locator("#reset").click()
  assert.deepEqual(await getState(), desktopSaved)
  await page.locator("#reset").click()
  await page.keyboard.press("Escape")
  assert.deepEqual(await getState(), desktopSaved)

  // 8. Mobile (390px) independent layout editing: span buttons & edge handles hidden, order-only edit
  await viewport(390)
  await page.waitForFunction(() => document.querySelector("#grid").dataset.mode === "mobile")
  await edit.tap()
  assert.equal(await page.locator(".dx-size-btn:visible").count(), 0)
  assert.equal(await page.locator(".dx-edge-handle:visible").count(), 0)

  const hostBox = await card("system-host").boundingBox()
  const trendMobBox = await card("trend").boundingBox()
  const cdp = await page.context().newCDPSession(page)
  for (const [type, y] of [
    ["touchStart", hostBox.y + 20],
    ["touchMove", hostBox.y + 60],
    ["touchMove", trendMobBox.y + 50],
    ["touchEnd", 0],
  ]) {
    await cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{x: hostBox.x + hostBox.width / 2, y}],
    })
  }
  const phoneLayout = await getState()
  assert.equal(phoneLayout[0].id, "trend")
  assert.equal(phoneLayout[1].id, "system-host")
  await check("grid-mobile-edit")

  // Switch back to desktop while editing: desktop draft stays independent, Save persists BOTH
  await viewport(1366)
  await page.waitForFunction(() => document.querySelector("#grid").dataset.mode === "desktop")
  assert.deepEqual(await getState(), desktopSaved)
  await save.click()

  // Reload on mobile -> mobile layout restored independently!
  await viewport(390)
  await page.reload()
  await card("system-host").waitFor()
  assert.deepEqual(await getState(), phoneLayout)
  await check("grid-mobile-390")

  // Toolbar remove in edit mode + re-add via + 添加卡片 modal
  await viewport(1366)
  await edit.click()
  await page.locator(".dx-toolbar-item .dx-remove-btn").click()
  assert.equal(await page.locator(".dx-toolbars #filters").count(), 0)
  await page.locator("#add-card").click()
  await page.locator('#catalog-modal [data-catalog-key="analytics/filters"] button').click()
  assert.equal(await page.locator(".dx-toolbars fixture-filters").count(), 1)
  await page.locator("#cancel").click()

  // Storage failure handling
  await page.evaluate(() => localStorage.setItem("dextop-layout-v3", "{bad"))
  await page.reload()
  await edit.click()
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw Error("quota") } })
  await save.click()
  await page.getByText(/未保存/).waitFor()
  await page.locator("#cancel").click()

  assert.deepEqual(errors, [])
}

;(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM,
    args: [
      "--headless=new",
      "--disable-background-networking",
      "--disable-component-update",
      "--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ],
  })
  try { await run(browser) } finally { await browser.close() }
})()
