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
  const page = await browser.newPage({hasTouch:true})
  page.setDefaultTimeout(5000)
  const errors = []
  page.on("pageerror",e => errors.push(e.message))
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
  const panel = page.locator("main > section").first()
  const feed = data => page.evaluate(s => {
    for (const el of document.querySelectorAll("main > [id]")) el.data = s
  },data)
  const goto = async () => {
    await page.goto(url)
    await page.getByText("12.0%",{exact:true}).first().waitFor()
  }
  await goto()
  const start = Date.now()
  await page.evaluate(() => {
    const now = Date.now
    window.useSampleTime = time => { Date.now = time ? () => time : now }
  })
  for (let i=0;i<=65;i++) {
    const time = start-(65-i)*1000
    await page.evaluate(t=>window.useSampleTime(t),time)
    await feed({...sample(i),host:"test-node",sampled_at_ms:time})
  }
  await page.evaluate(()=>window.useSampleTime())
  const screenshot = async name => {
    assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth))
    if (process.env.SHOTS) await page.screenshot({path:process.env.SHOTS+"/"+name+".png",fullPage:true})
  }
  for (const width of [1366,390,320]) {
    await page.setViewportSize({width,height:width===1366?768:844})
    assert((await page.locator("main").boundingBox()).height < (width===1366?85:145))
    await screenshot(width+"-closed")
    await ram.tap()
    await panel.locator(".group").first().waitFor()
    assert(Math.abs((await panel.boundingBox()).width-(await page.locator("main").boundingBox()).width)<1)
    await screenshot(width+"-memory")
    await ram.tap()
    await panel.waitFor({state:"hidden"})
  }
  await cpu.focus()
  await page.keyboard.press("Enter")
  const group = panel.getByRole("button",{name:"站点与代理"})
  await group.focus()
  await page.keyboard.press("Space")
  assert.equal(await group.getAttribute("aria-expanded"),"false")
  assert.match(await panel.locator(".coverage").textContent(),/60.0 秒 · 61 次/)
  const next = {...sample(61),host:"test-node"}
  next.profile.services[3].cpu_us = 500000
  const y = await page.evaluate(()=>{
    document.body.style.paddingBottom = "700px"
    scrollTo(0,190)
    return scrollY
  })
  assert.equal(y,190)
  await feed(next)
  assert.equal(await page.evaluate(()=>scrollY),y)
  assert(await group.evaluate(el=>el.matches(":focus")))
  assert.equal(await group.getAttribute("aria-expanded"),"false")
  assert.equal(await panel.locator(".group .num").first().textContent(),"25.60%")
  const cols = await panel.locator(".head span").evaluateAll(spans => spans.slice(-2).map(s => s.getBoundingClientRect().right))
  const nums = await panel.locator(".group").first().locator(".num").evaluateAll(spans => spans.map(s => s.getBoundingClientRect().right))
  assert.deepEqual(cols,nums)
  await page.evaluate(()=>{
    document.body.style.paddingBottom = ""
    scrollTo(0,0)
  })
  await screenshot("320-cpu")
  await panel.getByText("近 60 秒峰值").click()
  await panel.getByText("内存",{exact:true}).click()
  await panel.locator("input").uncheck()
  assert.equal(await panel.locator(".plain").count(),8)
  await panel.locator("input").check()
  const test = async (i,a,b,cache) => {
    const s = sample(i)
    s.sampled_at_ms = start+2000+i*100
    s.host = "another-host"
    s.profile.services = s.profile.services.slice(0,2)
    s.profile.services[0].bytes = a===null ? null : a*MiB
    s.profile.services[0].file = cache*MiB
    s.profile.services[1].bytes = b*MiB
    await feed(s)
  }
  await test(1,90,10,15)
  await test(2,1,80,1)
  await test(3,null,400,1)
  await test(3,900,900,0)
  const numbers = panel.locator(".group .num")
  assert.deepEqual(await numbers.allTextContents(),["100.0","17.0"])
  await panel.getByText("近 60 秒平均").click()
  assert.deepEqual(await numbers.allTextContents(),["90.5","10.0"])
  await panel.getByText("实时").click()
  assert.deepEqual(await numbers.allTextContents(),["—","—"])
  await test(4,3,4,5)
  assert.deepEqual(await numbers.allTextContents(),["7.0","—"])
  await panel.getByText("CPU",{exact:true}).click()
  await panel.getByText("近 60 秒平均").click()
  const weighted = {...sample(5),host:"another-host",sampled_at_ms:start+2500}
  weighted.profile.services.length = 2
  weighted.profile.elapsed_us = 2000000
  weighted.profile.services[0].cpu_us = 1000000
  weighted.profile.services[1].cpu_us = 0
  await feed(weighted)
  assert.deepEqual(await numbers.allTextContents(),["9.80%","1176.0"])
  await page.evaluate(() => window.useSampleTime(Date.now()+10000))
  await panel.getByText("实时").click()
  await panel.getByText(/采样已过期/).waitFor()
  const recovered = {...weighted,sampled_at_ms:start+11000}
  await feed(recovered)
  await panel.getByText(/有间断/).waitFor()
  assert.equal(await panel.locator(".stale").count(),0)
  await page.setViewportSize({width:1366,height:768})
  for (layout of ["single","double","legacy"]) {
    await goto()
    await cpu.click()
    if (layout==="legacy") await page.getByText("正在积累样本").waitFor()
    else await panel.waitFor()
    if (layout==="double") {
      await page.locator("system-memory summary").last().click()
      await page.locator("section").nth(1).waitFor()
      assert.equal(await page.locator("section:visible").count(),2)
    }
  }
  assert.deepEqual(errors,[])
}

;(async()=>{
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM,
    args:["--headless=new","--disable-background-networking","--disable-component-update","--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]})
  try { await run(browser) } finally { await browser.close() }
})()
