// Run against a loopback dextop with dextop.toml's three widgets and a trusted system package.
const {chromium} = require("playwright")
const assert = require("node:assert/strict")
const url = "http://127.0.0.1:8080/"
const MiB = 2**20
function sample(i) {
  const names = ["Edge (shared)", "Example Proxy", "Store", "Metrics", "Dashboard", "Network", "Engine", "Runtime"]
  const services = names.map((name,j) => ({
    name, group:["站点与代理","统计与看板","系统服务"][Math.floor(j/3)],
    cpu_us: [36000,8000,5000,3000,12000,0,2130,3800][j],
    bytes: [32+i%5,114,64,78,14,25,18,29][j]*MiB, file:(j+1)*MiB
  }))
  return {host:"sample-host",sampled_at_ms:Date.now(),cpu_percent:12+5*Math.sin(i),
    memory_total_bytes:4096*MiB,memory_used_bytes:(1720+i%6*20)*MiB,
    profile:{cores:2,elapsed_us:1000000,services}}
}

async function run(browser) {
  const context = await browser.newContext({hasTouch:true, colorScheme:"dark"})
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on("pageerror", e => errors.push("pageerror: " + e.message))
  page.on("console", msg => {
    if (msg.type() === "error") errors.push("console.error: " + msg.text())
  })
  let layout = "normal"
  await page.route("**/*", async route => {
    const u = route.request().url()
    if (!u.startsWith(url)) return route.abort()
    if (u.endsWith("api/widgets")) {
      const widgets = await (await route.fetch()).json()
      const second = widgets.map(w => ({...w,instance:"second",id:w.id+"2"}))
      const panels = layout==="single" ? [widgets[1]] : layout==="double" ? widgets.concat(second) : widgets
      return route.fulfill({json:panels.map(w=>({...w,refresh_ms:120000}))})
    }
    if (u.includes("api/data/")) {
      const s = sample(0)
      s.sampled_at_ms -= 4500
      if (layout==="legacy") delete s.profile
      return route.fulfill({json:s})
    }
    return route.continue()
  })
  const cpu = page.locator("system-cpu summary").first()
  const ram = page.locator("system-memory summary").first()
  const card = page.locator("main > article").first()
  const panel = page.locator('main dialog[open] section[aria-label="服务资源分析"]').first()
  const themeBtn = page.locator("#theme-toggle")
  const feed = data => page.evaluate(s => {
    for (const el of document.querySelectorAll("main [data-dextop-widget]")) el.data = s
  }, data)
  const goto = async () => {
    await page.goto(url)
    await page.getByText("12.0%", {exact:true}).first().waitFor()
  }

  // 1. Default theme must be light even when browser prefers dark color scheme.
  await goto()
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

  // 2. Toggle to dark theme, verify CustomEvent, CSS tokens, localStorage, and persistence across reload.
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

  // Reload and verify dark theme persists without flash.
  await goto()
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark")
  assert.equal((await themeBtn.textContent()).trim(), "浅色")

  // Switch back to light and verify persistence across reload.
  await page.evaluate(() => {
    window.__themeEvents = []
    window.addEventListener("dextop:themechange", e => window.__themeEvents.push(e.detail.theme))
  })
  await themeBtn.click()
  assert.deepEqual(await page.evaluate(() => window.__themeEvents), ["light"])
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
    await feed({...sample(i), host:"test-node", sampled_at_ms:time})
  }
  await page.evaluate(() => window.useSampleTime())

  const screenshot = async name => {
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `overflow on ${name}`)
    if (process.env.SHOTS) await page.screenshot({path: process.env.SHOTS + "/" + name + ".png", fullPage: true, animations: "disabled"})
  }

  // 4. Light theme: responsive checks (1366, 390, 320), collapsed & expanded.
  for (const width of [1366, 860, 390, 320]) {
    await page.setViewportSize({width, height: width === 1366 ? 768 : 844})
    assert((await page.locator("main").boundingBox()).height < (width === 1366 ? 85 : 145))
    await screenshot("light-" + width + "-closed")
    await ram.tap()
    await panel.locator(".group").first().waitFor()
    const mainBox = await page.locator("main").boundingBox()
    const cardBox = await card.boundingBox()
    const panelBox = await panel.boundingBox()
    assert(width > 760 ? cardBox.width < mainBox.width / 2 : Math.abs(cardBox.width - mainBox.width) < 1)
    assert(panelBox.width >= mainBox.width * .85)
    // Verify two separate segmented controls, each with 1 active button.
    assert.equal(await panel.locator('nav[aria-label="资源"] button[aria-pressed="true"]').count(), 1)
    assert.equal(await panel.locator('nav[aria-label="时间"] button[aria-pressed="true"]').count(), 1)
    await screenshot("light-" + width + "-memory")
    await panel.getByText("关闭").click()
    await panel.waitFor({state:"hidden"})
  }

  // 5. Dark theme screenshots at desktop (1366) and mobile (390) expanded.
  await themeBtn.click()
  await page.setViewportSize({width: 1366, height: 768})
  await screenshot("dark-1366-closed")
  await ram.click()
  await panel.locator(".group").first().waitFor()
  await screenshot("dark-1366-memory")
  await panel.locator('nav[aria-label="资源"]').getByText("CPU", {exact:true}).click()
  await screenshot("dark-1366-cpu")
  await page.setViewportSize({width: 390, height: 844})
  await screenshot("dark-390-cpu")
  await page.keyboard.press("Escape")
  await panel.waitFor({state:"hidden"})
  await themeBtn.click()
  await page.setViewportSize({width: 320, height: 844})

  // 6. Keyboard navigation, focus & scroll preservation across live rank changes.
  await cpu.focus()
  await page.keyboard.press("Enter")
  const group = panel.getByRole("button", {name:"站点与代理"})
  await group.focus()
  await page.keyboard.press("Space")
  assert.equal(await group.getAttribute("aria-expanded"), "false")
  assert.match(await panel.locator(".coverage").textContent(), /60\.0 秒 · 61 次/)
  const next = {...sample(61), host:"test-node"}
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
  assert.equal(await panel.locator(".group .num").first().textContent(), "25.60%")
  const cols = await panel.locator(".head > span").evaluateAll(spans => spans.slice(-2).map(s => Math.round(s.getBoundingClientRect().right)))
  const nums = await panel.locator(".group").first().locator(".num").evaluateAll(spans => spans.map(s => Math.round(s.getBoundingClientRect().right)))
  assert.deepEqual(cols, nums)
  await page.evaluate(() => {
    document.body.style.paddingBottom = ""
    scrollTo(0, 0)
  })
  await screenshot("light-320-cpu")

  // 7. Window switching, grouping toggle, missing/invalid values, weighted CPU average, stale & recovery.
  await panel.getByText("近 60 秒峰值").click()
  await panel.locator('nav[aria-label="资源"]').getByText("内存", {exact:true}).click()
  await panel.locator("input").uncheck()
  assert.equal(await panel.locator(".plain").count(), 8)
  await panel.locator("input").check()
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
  const numbers = panel.locator(".group .num")
  assert.deepEqual(await numbers.allTextContents(), ["100.0", "17.0"])
  await panel.getByText("近 60 秒平均").click()
  assert.deepEqual(await numbers.allTextContents(), ["90.5", "10.0"])
  await panel.getByText("实时").click()
  assert.deepEqual(await numbers.allTextContents(), ["—", "—"])
  await test(4, 3, 4, 5)
  assert.deepEqual(await numbers.allTextContents(), ["7.0", "—"])
  await panel.locator('nav[aria-label="资源"]').getByText("CPU", {exact:true}).click()
  await panel.getByText("近 60 秒平均").click()
  const weighted = {...sample(5), host:"another-host", sampled_at_ms: start + 2500}
  weighted.profile.services.length = 2
  weighted.profile.elapsed_us = 2000000
  weighted.profile.services[0].cpu_us = 1000000
  weighted.profile.services[1].cpu_us = 0
  await feed(weighted)
  assert.deepEqual(await numbers.allTextContents(), ["9.80%", "1176.0"])
  await page.evaluate(() => window.useSampleTime(Date.now() + 10000))
  await panel.getByText("实时").click()
  await panel.getByText(/采样已过期/).waitFor()
  const recovered = {...weighted, sampled_at_ms: start + 11000}
  await feed(recovered)
  await panel.getByText(/有间断/).waitFor()
  assert.equal(await panel.locator(".stale").count(), 0)

  // 8. Single, double, and legacy layouts.
  await page.setViewportSize({width: 1366, height: 768})
  for (layout of ["single", "double", "legacy"]) {
    await goto()
    await cpu.click()
    if (layout === "legacy") await page.getByText("正在积累样本").waitFor()
    else await panel.waitFor()
    if (layout === "double") {
      await page.keyboard.press("Escape")
      await page.locator("system-memory summary").last().click()
      await page.locator('section[aria-label="服务资源分析"]').nth(1).waitFor()
      assert.equal(await page.locator('section[aria-label="服务资源分析"]:visible').count(), 1)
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
