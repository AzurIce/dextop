// Headless Playwright E2E regression for the independent Dashboard Composer:
// real server-side /api/catalog + /api/layout (GET/PUT/DELETE) persistence to layout.json,
// + 添加卡片 multi-instance, ⚙ 配置 live preview (dextop:config), × 移除, Cancel rollback,
// Reset to default, 0px height shift, light/dark themes, and 1366/390/320 zero-overflow.
const {chromium} = require("playwright")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const url = "http://127.0.0.1:8080/"
const MiB = 2 ** 20

function makeSample() {
  const names = ["Edge Proxy", "Analytics API", "Dextop Host", "Systemd Network"]
  const services = names.map((name, j) => ({
    name,
    group: j < 2 ? "站点与代理" : "系统服务",
    cpu_us: [38000, 14000, 9000, 3000][j],
    bytes: [42, 86, 24, 18][j] * MiB,
    file: (j + 2) * MiB,
  }))
  return {
    host: "origin-node",
    sampled_at_ms: Date.now(),
    cpu_percent: 14.8,
    memory_total_bytes: 4096 * MiB,
    memory_used_bytes: 1840 * MiB,
    profile: {cores: 2, elapsed_us: 1000000, services},
  }
}

async function run(browser) {
  const layoutFile = process.env.LAYOUT_FILE
  assert(layoutFile, "LAYOUT_FILE env var is required")

  const page = await browser.newPage({hasTouch: true, viewport: {width: 1366, height: 820}})
  page.setDefaultTimeout(6000)
  const errors = []
  page.on("pageerror", e => errors.push("pageerror: " + e.message))
  page.on("console", e => { if (e.type() === "error") errors.push("console.error: " + e.text()) })

  // Mock only the telemetry payload so snapshots have deterministic rich service profiles.
  // /api/catalog and /api/layout (GET/PUT/DELETE) hit the real Rust backend!
  await page.route("**/api/data/**", route => route.fulfill({json: makeSample()}))

  const shot = async name => {
    const ok = await page.evaluate(() => {
      const noOverflow = document.documentElement.scrollWidth <= innerWidth
      const hosts = [...document.querySelectorAll("system-host")]
      const shadowOk = hosts.every(h => {
        const rect = h.getBoundingClientRect()
        const bar = h.shadowRoot.querySelector(".host-bar")
        const drw = h.shadowRoot.querySelector(".drawer")
        return bar.scrollWidth <= rect.width + 1 && (drw.hidden || drw.scrollWidth <= rect.width + 1)
      })
      return noOverflow && shadowOk
    })
    assert(ok, `horizontal overflow detected on ${name}`)
    if (process.env.SHOTS) {
      await page.screenshot({path: `${process.env.SHOTS}/${name}.png`, fullPage: true, animations: "disabled"})
    }
  }

  // 1. Initial load in view mode (zero extra edit controls)
  await page.goto(url)
  await page.getByText("自动更新中").waitFor()
  await page.getByText("14.8%").waitFor()
  assert.equal(await page.locator(".dx-card").count(), 1)
  assert.equal(await page.locator(".dx-edit-pill:visible").count(), 0)
  await shot("composer-view-light-1366")

  // 2. Enter edit mode: verify 0px height shift & server sync badge
  const hBefore = (await page.locator(".dx-card").first().boundingBox()).height
  await page.locator("#edit").click()
  await page.locator(".dx-grid.editing").waitFor()
  const hAfter = (await page.locator(".dx-card").first().boundingBox()).height
  assert.equal(Math.round((hAfter - hBefore) * 100) / 100, 0, `edit mode shifted height: ${hBefore} -> ${hAfter}`)
  assert.match(await page.locator(".dx-tools-msg").textContent(), /桌面 · 服务端已同步/)
  await shot("composer-edit-light-1366")

  // 3. Open + 添加卡片 modal and verify catalog metadata
  await page.locator("#add-card").click()
  await page.locator("#catalog-modal:not([hidden])").waitFor()
  assert.match(await page.locator("#catalog-modal").textContent(), /主机实时 CPU、内存与各服务用量排行/)
  assert.match(await page.locator("#catalog-modal").textContent(), /已添加 ×1/)
  await shot("composer-catalog-modal")

  // Add a 2nd instance of local/host
  await page.locator('#catalog-modal [data-catalog-key="local/host"] button').click()
  await page.locator("#catalog-modal").waitFor({state: "hidden"})
  assert.equal(await page.locator(".dx-card").count(), 2)

  // 4. Open ⚙ 配置 modal on the 2nd card and verify live preview via dextop:config
  const secondCard = page.locator(".dx-card").nth(1)
  await secondCard.locator(".dx-config-btn").click()
  await page.locator("#config-modal:not([hidden])").waitFor()
  await page.locator('#config-modal input[name="__card_title"]').fill("内存排行")
  await page.locator('#config-modal select[name="default_panel"]').selectOption("memory")
  await page.locator('#config-modal input[name="grouped"]').uncheck()
  // Live preview applied immediately!
  const secondHost = secondCard.locator("system-host")
  assert.equal(await secondHost.evaluate(el => el.shadowRoot.querySelector(".drawer").hidden), false)
  assert.equal(await secondHost.evaluate(el => el.shadowRoot.querySelector("input").checked), false)
  assert.equal(await secondHost.evaluate(el => el.shadowRoot.querySelector(".card-badge").textContent), "内存排行")
  assert.match(await secondCard.locator(".dx-pill-grip").textContent(), /内存排行/)
  await shot("composer-config-modal")
  await page.locator("#config-done").click()

  // 5. Test Cancel rollback: remove first card, then cancel -> everything reverts & no layout.json written
  await page.locator(".dx-card").first().locator(".dx-remove-btn").click()
  assert.equal(await page.locator(".dx-card").count(), 1)
  await page.locator("#cancel").click()
  await page.locator("#edit:not([hidden])").waitFor()
  assert.equal(await page.locator(".dx-card").count(), 1)
  assert.equal(await page.locator("system-host").first().evaluate(el => el.shadowRoot.querySelector(".drawer").hidden), true)
  assert.equal(fs.existsSync(layoutFile), false, "cancel must not write layout.json")

  // 6. Compose two side-by-side span-6 host cards with independent configs and SAVE to server
  await page.locator("#edit").click()
  await page.locator("#add-card").click()
  await page.locator('#catalog-modal [data-catalog-key="local/host"] button').click()
  assert.equal(await page.locator(".dx-card").count(), 2)

  // Configure card 1: span 6, CPU expanded, grouped=true, title="CPU 监控"
  const card1 = page.locator(".dx-card").nth(0)
  const card2 = page.locator(".dx-card").nth(1)
  await card1.locator('.dx-size-btn[data-set-span="6"]').click()
  await card1.locator(".dx-config-btn").click()
  await page.locator('#config-modal input[name="__card_title"]').fill("CPU 监控")
  await page.locator('#config-modal select[name="default_panel"]').selectOption("cpu")
  await page.locator("#config-done").click()

  // Configure card 2: span 6, memory expanded, grouped=false, title="内存明细"
  await card2.locator('.dx-size-btn[data-set-span="6"]').click()
  await card2.locator(".dx-config-btn").click()
  await page.locator('#config-modal input[name="__card_title"]').fill("内存明细")
  await page.locator('#config-modal select[name="default_panel"]').selectOption("memory")
  await page.locator('#config-modal input[name="grouped"]').uncheck()
  await page.locator("#config-done").click()

  // Verify both cards sit side-by-side on the same row
  const b1 = await card1.boundingBox()
  const b2 = await card2.boundingBox()
  assert(Math.abs(b1.y - b2.y) < 1, `cards should share top row: y1=${b1.y}, y2=${b2.y}`)
  assert(b2.x > b1.x + b1.width, "second card should be to the right of first card")
  await shot("composer-edit-two-cards-1366")

  await page.locator("#save").click()
  await page.locator("#edit:not([hidden])").waitFor()
  assert.equal(fs.existsSync(layoutFile), true, "save must write layout.json on server")
  const mode = fs.statSync(layoutFile).mode & 0o777
  assert.equal(mode, 0o640, `layout.json mode should be 0640, got ${mode.toString(8)}`)
  await shot("composer-view-two-cards-1366")

  // 7. Reload page -> verify server layout.json restores BOTH cards + configs + titles!
  await page.reload()
  await page.getByText("自动更新中").waitFor()
  assert.equal(await page.locator(".dx-card").count(), 2)
  const restored = await page.locator("system-host").evaluateAll(els => els.map(el => ({
    cardTitle: el.dataset.cardTitle,
    span: Number(el.closest(".dx-card").dataset.span),
    open: !el.shadowRoot.querySelector(".drawer").hidden,
    cpuExpanded: el.shadowRoot.querySelector('[data-metric="cpu"]').getAttribute("aria-expanded"),
    memExpanded: el.shadowRoot.querySelector('[data-metric="memory"]').getAttribute("aria-expanded"),
    grouped: el.shadowRoot.querySelector("input").checked,
  })))
  assert.deepEqual(restored, [
    {cardTitle: "CPU 监控", span: 6, open: true, cpuExpanded: "true", memExpanded: "false", grouped: true},
    {cardTitle: "内存明细", span: 6, open: true, cpuExpanded: "false", memExpanded: "true", grouped: false},
  ])

  // 8. Dark theme view & edit screenshots
  await page.locator("#theme-toggle").click()
  await shot("composer-view-dark-1366")
  await page.locator("#edit").click()
  await shot("composer-edit-dark-1366")
  await page.locator("#cancel").click()
  await page.locator("#theme-toggle").click()

  // 9. Mobile 390px and 320px checks
  await page.setViewportSize({width: 390, height: 844})
  await page.waitForFunction(() => document.querySelector("#grid").dataset.mode === "mobile")
  await shot("composer-mobile-390")
  await page.locator("#edit").tap()
  assert.match(await page.locator(".dx-tools-msg").textContent(), /手机 · 服务端已同步/)
  await shot("composer-mobile-edit-390")
  await page.locator("#cancel").tap()
  await page.setViewportSize({width: 320, height: 844})
  await shot("composer-mobile-320")

  // 10. Reset to default (DELETE /api/layout) -> removes layout.json and restores single card
  await page.setViewportSize({width: 1366, height: 820})
  await page.locator("#edit").click()
  await page.locator("#reset").click()
  await page.getByText(/已恢复默认布局/).waitFor()
  assert.equal(fs.existsSync(layoutFile), false, "DELETE /api/layout must remove layout.json")
  assert.equal(await page.locator(".dx-card").count(), 1)
  await page.reload()
  await page.getByText("自动更新中").waitFor()
  assert.equal(await page.locator(".dx-card").count(), 1)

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
