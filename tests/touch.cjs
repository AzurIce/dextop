// Headless touch reliability test: drag reorder immediately followed by tap on #save
// at 0ms / 50ms / 130ms / 220ms / 420ms must save on the very first tap, while invalid
// toolbar gestures (drag-onto-toolbar, long press, blur, multi-touch, cancel, slide, scroll) are rejected.
const assert = require("node:assert/strict")
const {chromium} = require("playwright")
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function gestures(page, url) {
  const client = await page.context().newCDPSession(page)
  const send = (type, ...touchPoints) =>
    client.send("Input.dispatchTouchEvent", {type: "touch" + type, touchPoints})
  const edit = page.locator("#edit")
  const firstCard = page.locator(".dx-card").filter({has: page.locator("#system-host")})
  const secondCard = page.locator(".dx-card").filter({has: page.locator("#system-host-2")})
  const center = async selector => {
    const b = await page.locator(selector).boundingBox()
    return {x: b.x + b.width / 2, y: b.y + b.height / 2}
  }
  const swapped = async () => (await firstCard.boundingBox()).y > (await secondCard.boundingBox()).y

  await page.addInitScript(() => {
    window.clicks = []
    addEventListener("click", e => {
      const btn = e.target instanceof Element ? e.target.closest("button") : null
      window.clicks.push([btn ? btn.id : e.target.id, e.isTrusted])
    }, true)
  })
  await page.goto(url)
  await firstCard.waitFor()
  await secondCard.waitFor()
  await edit.tap()
  await wait(300)

  for (const [gap, hold] of [[0, 0], [50, 0], [130, 0], [220, 0], [50, 80], [130, 80], [420, 0]]) {
    const a = await firstCard.boundingBox(), b = await secondCard.boundingBox()
    const target = await center("#save")
    await page.evaluate(() => { window.clicks = [] })
    const ax = a.x + a.width / 2
    const ay = a.y + a.height / 2
    const by = b.y + b.height / 2
    for (let i = 0; i <= 8; i++) {
      if (i) await wait(16)
      await send(i ? "Move" : "Start", {x: ax, y: ay + (by - ay) * i / 8})
    }
    await send("End")
    // Immediate tap on #save with zero auto-wait or extra pause!
    if (gap) await wait(gap)
    if (hold) {
      await send("Start", target)
      await wait(hold)
      await send("End")
    } else {
      await page.touchscreen.tap(target.x, target.y)
    }
    await edit.waitFor({timeout: 1500})
    assert.equal(await swapped(), a.y < b.y, `order mismatch after drag gap=${gap} hold=${hold}`)
    assert.deepEqual(await page.evaluate(() => window.clicks), [["save", true]])
    await page.reload()
    await firstCard.waitFor()
    assert.equal(await swapped(), a.y < b.y, `reload mismatch after drag gap=${gap} hold=${hold}`)
    console.log("saved and restored", gap, hold)
    await edit.tap()
    await wait(300)
  }

  // Dragging onto #save must NOT trigger save
  const saved = () => page.evaluate(() => localStorage.getItem("dextop-layout-v3"))
  const initial = await saved()
  const save = await center("#save"), reset = await center("#reset")
  const a = await firstCard.boundingBox()
  await send("Start", {x: a.x + a.width / 2, y: a.y + a.height / 2})
  await send("Move", save)
  await send("End")
  await edit.waitFor({state: "hidden"})
  assert.equal(await saved(), initial)
  await page.locator("#cancel").tap()
  await edit.tap()
  await wait(300)
  assert(await swapped())

  // Unintended touches on toolbar buttons must be rejected
  for (const point of [save, reset]) {
    for (const kind of ["long", "blur", "multi", "cancel", "slide", "scroll"]) {
      await send("Start", point)
      await wait(40)
      if (kind === "long") await wait(600)
      if (kind === "blur") await page.evaluate(() => window.dispatchEvent(new Event("blur")))
      if (kind === "multi") await send("Start", point, {...point, y: point.y + 70})
      if (kind === "slide") await send("Move", {...point, y: point.y + 60})
      if (kind === "scroll") await page.evaluate(() => {
        document.body.style.minHeight = "200vh"
        scrollTo(0, 40)
      })
      await wait(60)
      await send(kind === "cancel" ? "Cancel" : "End")
      await wait(100)
      assert(await edit.isHidden(), kind)
      assert(await swapped(), kind)
      assert.equal(await saved(), initial, kind)
      await page.evaluate(() => scrollTo(0, 0))
    }
  }

  // Reset -> Undo Reset -> Cancel
  await page.locator("#reset").tap()
  assert(!await swapped())
  await page.locator("#reset").tap()
  assert(await swapped())
  await page.locator("#cancel").tap()
  await edit.waitFor()
}

async function run() {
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
  try {
    const page = await browser.newPage({hasTouch: true, isMobile: true, viewport: {width: 390, height: 844}})
    const errors = []
    page.on("pageerror", e => errors.push(e.message))
    await page.route("**/*", async route => {
      const u = route.request().url()
      if (!u.startsWith("http://127.0.0.1:8080/")) return route.abort()
      if (u.endsWith("api/catalog")) {
        const cat = await (await route.fetch()).json()
        const second = {...cat.items[0], instance: "second"}
        return route.fulfill({json: {items: [cat.items[0], second]}})
      }
      if (u.endsWith("api/layout") && route.request().method() === "GET") {
        const view = {
          toolbars: [],
          cards: [
            {id: "system-host", instance: "local", widget: "host", span: 12, title: "", config: {}},
            {id: "system-host-2", instance: "second", widget: "host", span: 12, title: "", config: {}},
          ],
        }
        return route.fulfill({json: {version: 3, persistence: "browser", desktop: view, mobile: view}})
      }
      if (u.includes("api/data/")) {
        return route.fulfill({
          json: {
            host: "sample",
            sampled_at_ms: Date.now(),
            cpu_percent: 13.6,
            memory_total_bytes: 4294967296,
            memory_used_bytes: 1870000000,
          },
        })
      }
      return route.continue()
    })
    await gestures(page, "http://127.0.0.1:8080/")
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}

run()
