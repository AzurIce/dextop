// Headless Playwright regression for consolidated <system-host> card, in-place drawer,
// half-width (span 6) & narrow mobile container queries, theme tokens, and live state retention.
const {chromium} = require("playwright")
const assert = require("node:assert/strict")
const url = "http://127.0.0.1:8080/"
const MiB = 2 ** 20

function sample(i) {
  const names = ["Edge (shared)", "Example Proxy", "Store", "Metrics", "Dashboard", "Network", "Engine", "Runtime"]
  const services = names.map((name, j) => ({
    name,
    group: ["站点与代理", "统计与看板", "系统服务"][Math.floor(j / 3)],
    cpu_us: [36000, 8000, 5000, 3000, 12000, 0, 2130, 3800][j],
    bytes: [32 + i % 5, 114, 64, 78, 14, 25, 18, 29][j] * MiB,
    file: (j + 1) * MiB,
  }))
  return {
    host: "sample-host",
    sampled_at_ms: Date.now(),
    cpu_percent: 12 + 5 * Math.sin(i),
    memory_total_bytes: 4096 * MiB,
    memory_used_bytes: (1720 + i % 6 * 20) * MiB,
    profile: {cores: 2, elapsed_us: 1000000, services},
  }
}

async function run(browser) {
  const context = await browser.newContext({hasTouch: true, colorScheme: "dark"})
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on("pageerror", e => errors.push("pageerror: " + e.message))
  page.on("console", msg => {
    if (msg.type() === "error") errors.push("console.error: " + msg.text())
  })

  let layoutMode = "normal"
  await page.route("**/*", async route => {
    const u = route.request().url()
    if (!u.startsWith(url)) return route.abort()
    if (u.endsWith("api/catalog")) {
      const cat = await (await route.fetch()).json()
      const items = cat.items.map(item => ({...item, refresh_ms: 120000}))
      if (layoutMode === "double") {
        items.push({...items[0], instance: "second"})
      }
      return route.fulfill({json: {items}})
    }
    if (u.endsWith("api/layout") && route.request().method() === "GET") {
      const cards = [
        {id: "system-host", instance: "local", widget: "host", span: 12, title: "", config: {}},
      ]
      if (layoutMode === "double") {
        cards.push({id: "system-host2", instance: "second", widget: "host", span: 12, title: "", config: {}})
      }
      const view = {toolbars: [], cards}
      return route.fulfill({json: {version: 3, persistence: "browser", desktop: view, mobile: view}})
    }
    if (u.includes("api/data/")) {
      const s = sample(0)
      s.sampled_at_ms -= 4500
      if (layoutMode === "legacy") delete s.profile
      return route.fulfill({json: s})
    }
    return route.continue()
  })

  const hostEl = page.locator("system-host").first()
  const cpuBtn = hostEl.locator('.metric-btn[data-metric="cpu"]')
  const ramBtn = hostEl.locator('.metric-btn[data-metric="memory"]')
  const drawer = hostEl.locator('section.drawer[aria-label="服务资源分析"]')
  const themeBtn = page.locator("#theme-toggle")

  const feed = data => page.evaluate(s => {
    for (const el of document.querySelectorAll("[data-dextop-widget]")) el.data = s
  }, data)

  const goto = async () => {
    await page.goto(url)
    await page.getByText("12.0%", {exact: true}).first().waitFor()
  }

  // 1. Default theme must be light even when browser prefers dark color scheme.
  await goto()
  assert.equal(await page.locator(".dx-card").count(), 1)
  const lightState = await page.evaluate(() => {
    const s = getComputedStyle(document.documentElement)
    return {
      theme: document.documentElement.dataset.theme,
      colorScheme: document.documentElement.style.colorScheme,
      bg: s.getPropertyValue("--dx-bg").trim(),
      surface: s.getPropertyValue("--dx-surface").trim(),
      accent: s.getPropertyValue("--dx-accent").trim(),
      barFill: s.getPropertyValue("--dx-bar-fill").trim(),
      barCache: s.getPropertyValue("--dx-bar-cache").trim(),
      ok: s.getPropertyValue("--dx-ok").trim(),
      cHuman: s.getPropertyValue("--dx-c-human").trim(),
      cCrawler: s.getPropertyValue("--dx-c-crawler").trim(),
      cAnomaly: s.getPropertyValue("--dx-c-anomaly").trim(),
      cError: s.getPropertyValue("--dx-c-error").trim(),
    }
  })
  assert.deepEqual(lightState, {
    theme: "light",
    colorScheme: "light",
    bg: "#f6f7f8",
    surface: "#ffffff",
    accent: "#255c99",
    barFill: "#33679e",
    barCache: "#b9cde2",
    ok: "#1b7f4b",
    cHuman: "#255c99",
    cCrawler: "#b4761c",
    cAnomaly: "#b84a54",
    cError: "#c23934",
  })
  assert.equal((await themeBtn.textContent()).trim(), "深色")

  // 2. Toggle to dark theme, verify CustomEvent, CSS tokens, localStorage, and reload persistence.
  await page.evaluate(() => {
    window.__themeEvents = []
    window.addEventListener("dextop:themechange", e => window.__themeEvents.push(e.detail.theme))
  })
  await themeBtn.click()
  assert.deepEqual(await page.evaluate(() => window.__themeEvents), ["dark"])
  assert.equal((await themeBtn.textContent()).trim(), "浅色")
  const darkState = await page.evaluate(() => {
    const s = getComputedStyle(document.documentElement)
    return {
      theme: document.documentElement.dataset.theme,
      colorScheme: document.documentElement.style.colorScheme,
      stored: localStorage.getItem("dextop-theme"),
      bg: s.getPropertyValue("--dx-bg").trim(),
      surface: s.getPropertyValue("--dx-surface").trim(),
      accent: s.getPropertyValue("--dx-accent").trim(),
      barFill: s.getPropertyValue("--dx-bar-fill").trim(),
      ok: s.getPropertyValue("--dx-ok").trim(),
      cError: s.getPropertyValue("--dx-c-error").trim(),
    }
  })
  assert.deepEqual(darkState, {
    theme: "dark",
    colorScheme: "dark",
    stored: "dark",
    bg: "#111214",
    surface: "#17191c",
    accent: "#6ea3db",
    barFill: "#6ea3db",
    ok: "#3ea870",
    cError: "#e86b66",
  })

  await goto()
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark")
  await themeBtn.click()
  assert.equal(await page.evaluate(() => localStorage.getItem("dextop-theme")), "light")
  await goto()
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light")

  // 3. Feed 66 frames of service metrics.
  const start = Date.now()
  await page.evaluate(() => {
    const now = Date.now
    window.useSampleTime = time => { Date.now = time ? () => time : now }
  })
  for (let i = 0; i <= 65; i++) {
    const time = start - (65 - i) * 1000
    await page.evaluate(t => window.useSampleTime(t), time)
    await feed({...sample(i), host: "test-node", sampled_at_ms: time})
  }
  await page.evaluate(() => window.useSampleTime())

  const verifyNoOverflow = async name => {
    const ok = await page.evaluate(() => {
      const pageOk = document.documentElement.scrollWidth <= innerWidth
      const hosts = [...document.querySelectorAll("system-host")]
      const shadowOk = hosts.every(h => {
        const rect = h.getBoundingClientRect()
        const bar = h.shadowRoot.querySelector(".host-bar")
        const drw = h.shadowRoot.querySelector(".drawer")
        return bar.scrollWidth <= rect.width + 1 && (drw.hidden || drw.scrollWidth <= rect.width + 1)
      })
      return pageOk && shadowOk
    })
    assert(ok, `horizontal overflow detected on ${name}`)
    if (process.env.SHOTS) {
      await page.screenshot({path: process.env.SHOTS + "/" + name + ".png", fullPage: true, animations: "disabled"})
    }
  }

  // 4. Responsive checks across desktop (1366, 860) and mobile (390, 320), collapsed & in-place expanded.
  for (const width of [1366, 860, 390, 320]) {
    await page.setViewportSize({width, height: width >= 860 ? 768 : 844})
    assert((await hostEl.boundingBox()).height < (width >= 860 ? 80 : 145))
    await verifyNoOverflow("system-light-" + width + "-closed")
    await ramBtn.tap()
    await drawer.locator(".group").first().waitFor()
    // Must be in-place inside the card (not a modal dialog)
    assert.equal(await page.locator("dialog[open]").count(), 0)
    assert.equal(await ramBtn.getAttribute("aria-expanded"), "true")
    assert.equal(await cpuBtn.getAttribute("aria-expanded"), "false")
    assert.equal(await drawer.locator('nav[aria-label="资源"] button[aria-pressed="true"]').count(), 1)
    assert.equal(await drawer.locator('nav[aria-label="时间"] button[aria-pressed="true"]').count(), 1)
    await verifyNoOverflow("system-light-" + width + "-memory")
    // Clicking memory button again collapses drawer in-place
    await ramBtn.tap()
    await drawer.waitFor({state: "hidden"})
  }

  // 5. Half-width (span 6) container-query check on 1366px and 860px desktop!
  await page.setViewportSize({width: 1366, height: 768})
  await page.locator("#edit").click()
  await page.locator('.dx-size-btn[data-set-span="6"]').click()
  await page.locator("#save").click()
  const cardBoxHalf = await page.locator(".dx-card").first().boundingBox()
  const gridBox = await page.locator("#grid").boundingBox()
  assert(cardBoxHalf.width < gridBox.width * 0.52, "system-host should be half-width (span 6)")
  await ramBtn.click()
  await drawer.locator(".group").first().waitFor()
  await verifyNoOverflow("system-half-width-1366-expanded")
  await page.setViewportSize({width: 860, height: 768})
  await verifyNoOverflow("system-half-width-860-expanded")
  await ramBtn.click()
  // Restore full width
  await page.setViewportSize({width: 1366, height: 768})
  await page.locator("#edit").click()
  await page.locator("#reset").click()
  await page.locator("#save").click()

  // 6. Dark theme screenshots at desktop (1366) and mobile (390) expanded.
  await themeBtn.click()
  await page.setViewportSize({width: 1366, height: 768})
  await ramBtn.click()
  await drawer.locator(".group").first().waitFor()
  await verifyNoOverflow("system-dark-1366-memory")
  await drawer.locator('nav[aria-label="资源"]').getByText("CPU", {exact: true}).click()
  assert.equal(await cpuBtn.getAttribute("aria-expanded"), "true")
  assert.equal(await ramBtn.getAttribute("aria-expanded"), "false")
  await verifyNoOverflow("system-dark-1366-cpu")
  await page.setViewportSize({width: 390, height: 844})
  await verifyNoOverflow("system-dark-390-cpu")
  await page.keyboard.press("Escape")
  await drawer.waitFor({state: "hidden"})
  await themeBtn.click()
  await page.setViewportSize({width: 320, height: 844})

  // 7. Keyboard navigation, focus & scroll preservation across live rank changes.
  await cpuBtn.focus()
  await page.keyboard.press("Enter")
  await drawer.locator(".group").first().waitFor()
  const group = drawer.getByRole("button", {name: "站点与代理"})
  await group.focus()
  await page.keyboard.press("Space")
  assert.equal(await group.getAttribute("aria-expanded"), "false")
  assert.match(await drawer.locator(".coverage").textContent(), /60\.0 秒 · 61 次/)

  const next = {...sample(61), host: "test-node"}
  next.profile.services[3].cpu_us = 500000
  const y = await page.evaluate(() => {
    document.body.style.paddingBottom = "1100px"
    scrollTo(0, 190)
    return scrollY
  })
  assert.equal(y, 190)
  await feed(next)
  assert.equal(await page.evaluate(() => scrollY), y)
  assert(await group.evaluate(el => el.matches(":focus")))
  assert.equal(await group.getAttribute("aria-expanded"), "false")
  assert.equal(await drawer.locator(".group .num").first().textContent(), "25.60%")
  const cols = await drawer.locator(".head > span").evaluateAll(spans => spans.slice(-2).map(s => Math.round(s.getBoundingClientRect().right)))
  const nums = await drawer.locator(".group").first().locator(".num").evaluateAll(spans => spans.map(s => Math.round(s.getBoundingClientRect().right)))
  assert.deepEqual(cols, nums)
  await page.evaluate(() => {
    document.body.style.paddingBottom = ""
    scrollTo(0, 0)
  })
  await verifyNoOverflow("system-light-320-cpu")

  // 8. Window switching, grouping toggle, missing/invalid values, weighted CPU average, stale & recovery.
  await drawer.getByText("近 60 秒峰值").click()
  await drawer.locator('nav[aria-label="资源"]').getByText("内存", {exact: true}).click()
  await drawer.locator("input").uncheck()
  assert.equal(await drawer.locator(".plain").count(), 8)
  await drawer.locator("input").check()
  const test = async (i, a, b, cache) => {
    const s = sample(i)
    s.sampled_at_ms = start + 2000 + i * 100
    s.host = "another-host"
    s.profile.services = s.profile.services.slice(0, 2)
    s.profile.services[0].bytes = a === null ? null : a * MiB
    s.profile.services[0].file = cache * MiB
    s.profile.services[1].bytes = b * MiB
    await feed(s)
  }
  await test(1, 90, 10, 15)
  await test(2, 1, 80, 1)
  await test(3, null, 400, 1)
  await test(3, 900, 900, 0)
  const numbers = drawer.locator(".group .num")
  assert.deepEqual(await numbers.allTextContents(), ["100.0", "17.0"])
  await drawer.getByText("近 60 秒平均").click()
  assert.deepEqual(await numbers.allTextContents(), ["90.5", "10.0"])
  await drawer.getByText("实时").click()
  assert.deepEqual(await numbers.allTextContents(), ["—", "—"])
  await test(4, 3, 4, 5)
  assert.deepEqual(await numbers.allTextContents(), ["7.0", "—"])
  await drawer.locator('nav[aria-label="资源"]').getByText("CPU", {exact: true}).click()
  await drawer.getByText("近 60 秒平均").click()
  const weighted = {...sample(5), host: "another-host", sampled_at_ms: start + 2500}
  weighted.profile.services.length = 2
  weighted.profile.elapsed_us = 2000000
  weighted.profile.services[0].cpu_us = 1000000
  weighted.profile.services[1].cpu_us = 0
  await feed(weighted)
  assert.deepEqual(await numbers.allTextContents(), ["9.80%", "1176.0"])
  await page.evaluate(() => window.useSampleTime(Date.now() + 10000))
  await drawer.getByText("实时").click()
  await drawer.getByText(/采样已过期/).waitFor()
  const recovered = {...weighted, sampled_at_ms: start + 11000}
  await feed(recovered)
  await drawer.getByText(/有间断/).waitFor()
  assert.equal(await drawer.locator(".stale").count(), 0)

  // 9. Double-instance and legacy (no profile) layouts.
  await page.setViewportSize({width: 1366, height: 768})
  for (layoutMode of ["double", "legacy"]) {
    await page.evaluate(() => localStorage.removeItem("dextop-layout-v3"))
    await goto()
    await cpuBtn.click()
    if (layoutMode === "legacy") {
      await page.getByText("正在积累样本").waitFor()
    } else {
      await drawer.waitFor()
      const secondRam = page.locator("system-host").nth(1).locator('.metric-btn[data-metric="memory"]')
      await secondRam.click()
      assert.equal(await page.locator('section.drawer[aria-label="服务资源分析"]:visible').count(), 2)
    }
  }

  assert.deepEqual(errors, [])
  await context.close()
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
