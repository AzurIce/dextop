// Use the same isolated loopback host as grid.cjs.
const assert = require("node:assert/strict")
const {chromium} = require("playwright")
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function gestures(page, url) {
  const client = await page.context().newCDPSession(page)
  const send = (type, ...touchPoints) =>
    client.send("Input.dispatchTouchEvent", {type: "touch" + type, touchPoints})
  const edit = page.locator("#edit")
  const cpu = page.locator("system-cpu")
  const memory = page.locator("system-memory")
  const center = async selector => {
    const b = await page.locator(selector).boundingBox()
    return {x: b.x + b.width / 2, y: b.y + b.height / 2}
  }
  const swapped = async () => (await cpu.boundingBox()).x > (await memory.boundingBox()).x
  await page.addInitScript(() => {
    window.clicks = []
    addEventListener("click", e => window.clicks.push([e.target.id, e.isTrusted]), true)
  })
  await page.goto(url)
  await edit.tap()
  await wait(420)
  for (const [gap, hold] of [[50,0],[130,0],[220,0],[50,80],[130,80],[220,80],[420,0]]) {
    const a = await cpu.boundingBox(), b = await memory.boundingBox()
    const target = await center("#save")
    await page.evaluate(() => { window.clicks = [] })
    for (let i = 0; i <= 9; i++) {
      if (i) await wait(18)
      await send(i ? "Move" : "Start", {x: a.x + 17 + (b.x - a.x) * i / 9, y: a.y - 18})
    }
    await send("End")
    // No locator auto-wait, extra tap or pause between drag and save.
    await wait(gap)
    if (hold) {
      await send("Start", target)
      await wait(hold)
      await send("End")
    } else {
      await page.touchscreen.tap(target.x, target.y)
    }
    await edit.waitFor({timeout: 1500})
    assert.equal(await swapped(), a.x < b.x)
    assert.deepEqual(await page.evaluate(() => window.clicks), [["save", true]])
    await page.reload()
    await cpu.waitFor()
    assert.equal(await swapped(), a.x < b.x)
    console.log("saved and restored", gap, hold)
    await edit.tap()
    await wait(420)
  }

  const saved = () => page.evaluate(() => localStorage.getItem("dextop-layout"))
  const initial = await saved()
  const save = await center("#save"), reset = await center("#reset")
  const a = await cpu.boundingBox()
  await send("Start", {x: a.x + 17, y: a.y - 18})
  await send("Move", save)
  await send("End")
  await edit.waitFor({state: "hidden"})
  assert.equal(await saved(), initial)
  await page.locator("#cancel").tap()
  await edit.tap()
  await wait(420)
  assert(await swapped())
  for (const point of [save, reset]) {
    for (const kind of ["long", "blur", "multi", "cancel", "slide", "scroll"]) {
      await send("Start", point)
      await wait(40)
      if (kind === "long") await wait(800)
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
  await page.locator("#reset").tap()
  assert(!await swapped())
  await page.locator("#reset").tap()
  assert(await swapped())
  await page.locator("#cancel").tap()
  await edit.waitFor()
}

async function run() {
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM,
    args:["--headless=new","--disable-background-networking","--disable-component-update","--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]})
  try {
    const page = await browser.newPage({hasTouch:true, isMobile:true, viewport:{width:390,height:844}})
    const errors = []
    page.on("pageerror", e => errors.push(e.message))
    await page.route("**/api/data/**", route => route.fulfill({json:{host:"sample", sampled_at_ms:Date.now(),
      cpu_percent:13.6, memory_total_bytes:4294967296, memory_used_bytes:1870000000}}))
    await gestures(page, "http://127.0.0.1:8080/")
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
}
run()
