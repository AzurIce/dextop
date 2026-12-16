// Same isolated host as services.cjs. Only synthetic data reaches the page.
const {chromium} = require("playwright")
const assert = require("node:assert/strict")
const url = "http://127.0.0.1:8080/"
const examples = [
  ["访问量",3,1,"12,684"], ["访客",3,1,"4,182"], ["请求",3,1,"39,236"], ["错误率",3,1,"0.28%"],
  ["最近 24 小时",8,2], ["热门页面",4,2], ["来源",6,2], ["浏览器",6,2], ["设备",6,2], ["地区",6,2]
]
function defineCards(examples) {
  examples.forEach(([title,width,mobileWidth,value],i)=>{
    customElements.define("fixture-"+i, class extends HTMLElement {
      static dextopCard = {title,width,mobileWidth,minWidth:value?2:4,mobileMinWidth:value?1:2}
      connectedCallback() {
        if (this.dataset.dextopInstance!=="fixture" || this.dataset.dextopWidget!=="example"+i || this.shadowRoot) {
          throw Error("mount contract")
        }
        const root = this.attachShadow({mode:"open"})
        root.innerHTML = `<style>
          :host{display:block;padding:14px;box-sizing:border-box;min-height:var(--dx-card-height,0px)}
          b{font-size:13px;font-weight:500;color:var(--dx-text-secondary)}
          strong{display:block;margin-top:6px;font-size:22px}
          button{float:right;color:var(--dx-accent);border:none;background:var(--dx-accent-soft);border-radius:6px;padding:5px 8px}
          svg{width:100%;display:block;height:max(200px,calc(var(--dx-card-height,0px) - 68px));margin-top:16px}
          p{font-size:12px;margin:10px 0;padding:5px;display:flex;justify-content:space-between;
            background:linear-gradient(to right,var(--dx-accent-bar) var(--bar),transparent var(--bar))}
        </style><b>${title}</b>`
        if (value) root.innerHTML += "<strong>"+value+"</strong>"
        else if (i===4) {
          root.innerHTML += `<button>全部</button><svg viewBox="0 0 400 120" preserveAspectRatio="none">
            <path fill="none" stroke="var(--dx-grid)" d="M0 20H400M0 60H400M0 100H400"/>
            <path fill="var(--dx-c-human-fill)" stroke="var(--dx-accent)" vector-effect="non-scaling-stroke"
              d="M0 95L20 76L43 85L64 81L80 84L98 70L120 70L138 40L160 45L180 30L200 55L220 61L240 50L262 48L280 30L300 37L320 21L340 38L360 41L380 50L400 32V120H0"/></svg>`
          root.querySelector("button").onclick = e => e.target.textContent="访客"
        } else {
          const labels = [["/","/docs","/posts","/feed","/about"],["直接访问","搜索","外部链接","其他"],
            ["Chrome","Safari","Firefox","Edge"],["移动设备","桌面","平板"],["东区","南区","北区","西区"]][i-5]
          labels.forEach((name,j)=>root.innerHTML += `<p style="--bar:${91-j*20}%">${name}<span>${1230-j*285}</span></p>`)
        }
      }
      set data(v) { this.samples = (this.samples || 0) + 1 }
    })
  })
}

async function run(browser) {
  const page = await browser.newPage({hasTouch:true})
  page.setDefaultTimeout(5000)
  const errors = []
  page.on("pageerror", e=>errors.push(e.message))
  page.on("console", e=>{if(e.type()==="error") errors.push(e.text())})
  let calls = 0
  await page.route("**/*",async route=>{
    const u = route.request().url()
    if (!u.startsWith(url)) return route.abort()
    if (u.endsWith("api/widgets")) {
      const original = await (await route.fetch()).json()
      const extra = examples.map((_,i)=>({id:"example"+i,element:"fixture-"+i,instance:"fixture",
        module:"/fixture.js",query:"snapshot",config:{title:"never-persist"},refresh_ms:120000}))
      return route.fulfill({json:[...original,...extra]})
    }
    if (u.endsWith("fixture.js")) return route.fulfill({contentType:"text/javascript",
      body:"("+defineCards.toString()+")("+JSON.stringify(examples)+")"})
    if (u.endsWith("fixture/snapshot")) {calls++;return route.fulfill({json:{}})}
    if (u.endsWith("local/snapshot")) return route.fulfill({json:{host:"test-node",sampled_at_ms:Date.now(),
      cpu_percent:18.6,memory_used_bytes:2280000000,memory_total_bytes:2**32}})
    return route.continue()
  })
  const viewport = width=>page.setViewportSize({width,height:width===1366?768:844})
  const edit = page.locator("#edit"), save = page.locator("#save")
  const card = id=>page.locator("article").filter({has:page.locator("#"+id)})
  const trend = card("example4"), first = card("example0")
  const coords = c=>c.evaluate(el=>[el.style.gridColumn,el.style.gridRow,el.querySelector("[data-dextop-widget]").style.getPropertyValue("--dx-card-height")])
  const layout = ()=>page.locator("article").evaluateAll(els=>els.map(el=>[el.style.gridColumn,el.style.gridRow]))
  const check = async name=>{
    assert(await page.evaluate(()=>{
      const boxes = [...document.querySelectorAll("article")].map(el=>el.getBoundingClientRect())
      return document.documentElement.scrollWidth<=innerWidth && boxes.every((a,i)=>boxes.slice(i+1).every(b=>
        a.bottom<=b.top || b.bottom<=a.top || a.right<=b.left || b.right<=a.left))
    }),name)
    if(process.env.SHOTS) await page.screenshot({path:process.env.SHOTS+"/"+name+".png",fullPage:true})
  }
  const drag = async (target,x,y)=>{
    const box = await target.boundingBox()
    const a=box.x+box.width/2,b=box.y+box.height/2
    await page.mouse.move(a,b)
    await page.mouse.down()
    await page.mouse.move(a+x,b+y,{steps:8})
    await page.locator(".preview").waitFor()
    await page.mouse.up()
  }
  await viewport(1366)
  const response = await page.goto(url)
  assert.match(response.headers()["content-security-policy"],/frame-ancestors .none./)
  assert.match(await page.locator("meta[http-equiv]").getAttribute("content"),/script-src .self./)
  await page.getByText("自动更新中").waitFor()
  assert.equal(calls,1)
  const original = await layout()
  for(const width of [1366,860,390,320,260]) {
    await viewport(width)
    await page.waitForFunction(n=>getComputedStyle(document.querySelector("main")).getPropertyValue("--columns")===n,width<=760?"2":"12")
    await check("grid-"+width)
  }
  await viewport(1366)
  await page.locator("#theme-toggle").click()
  await check("grid-dark")
  await page.locator("#theme-toggle").click()
  const selector = trend.locator("fixture-4 button")
  await selector.click()
  await edit.click()
  await check("grid-edit")
  await drag(first.locator(".move"),295,0)
  assert.deepEqual((await layout())[3],original[4])
  await drag(trend.locator(".resize"),-100,96)
  const resized = await coords(trend)
  assert.match(resized[0],/span 7/)
  assert.match(resized[2],/px/)
  await check("grid-resized")
  await first.locator(".move").press("ArrowDown")
  assert.notEqual((await coords(first))[1],original[3][1])
  await first.locator(".move").click()
  await page.getByText("加高",{exact:true}).click()
  await page.locator("#done").click()
  assert.match((await coords(first))[2],/px/)
  const desktop = await layout(), finalTrend = await coords(trend)
  await save.click()
  assert.equal(await selector.textContent(),"访客")
  assert.equal(calls,1)
  assert(!/never-persist|test-node|snapshot/.test(await page.evaluate(()=>localStorage.getItem("dextop-layout"))))
  await page.reload()
  await trend.waitFor()
  assert.deepEqual(await layout(),desktop)
  assert.deepEqual(await coords(trend),finalTrend)
  await edit.click()
  await page.locator("#reset").click()
  assert.deepEqual(await layout(),original)
  await page.locator("#reset").click()
  assert.deepEqual(await layout(),desktop)
  await page.locator("#reset").click()
  await page.keyboard.press("Escape")
  assert.deepEqual(await layout(),desktop)
  await viewport(390)
  await edit.tap()
  const cpu = card("processor")
  const touch = await page.context().newCDPSession(page)
  const box = await cpu.locator(".move").boundingBox()
  for (const [type,dx] of [["touchStart",0],["touchMove",60],["touchMove",180],["touchEnd",0]]) {
    await touch.send("Input.dispatchTouchEvent",{type,touchPoints:type==="touchEnd"?[]:[{x:box.x+20+dx,y:box.y+12}]})
  }
  assert.match((await coords(cpu))[0],/^2 /)
  const phone = await layout()
  const grip = await cpu.locator(".resize").boundingBox()
  for (const [type,dy] of [["touchStart",0],["touchMove",54],["touchMove",100],["touchEnd",0]]) {
    await touch.send("Input.dispatchTouchEvent",{type,touchPoints:type==="touchEnd"?[]:[{x:grip.x+12,y:grip.y+12+dy}]})
  }
  assert.match((await coords(cpu))[2],/px/)
  await cpu.locator(".resize").tap()
  await page.locator("#auto").tap()
  await page.locator("#done").tap()
  assert.equal((await coords(cpu))[2],"")
  await check("grid-phone-edit")
  await viewport(1366)
  await page.waitForFunction(()=>document.querySelector("main").style.getPropertyValue("--columns")==="12")
  assert.deepEqual(await layout(),desktop)
  await save.click()
  await viewport(390)
  await page.reload()
  await cpu.waitFor()
  assert.deepEqual(await layout(),phone)
  await edit.tap()
  await page.locator("#reset").tap()
  await page.locator("#cancel").tap()
  assert.deepEqual(await layout(),phone)
  await edit.click()
  const handle = await cpu.locator(".move").boundingBox()
  await page.mouse.move(handle.x+10,handle.y+12)
  await page.mouse.down()
  await page.mouse.move(260,837,{steps:4})
  await page.waitForFunction(()=>scrollY>180)
  await page.mouse.up()
  await check("grid-scroll")
  await page.locator("#cancel").click()
  assert.deepEqual(await layout(),phone)
  await page.evaluate(()=>localStorage.setItem("dextop-layout","{"))
  await page.reload()
  await edit.click()
  await page.evaluate(()=>{Storage.prototype.setItem=()=>{throw Error()}})
  await save.click()
  await page.getByText(/未保存/).waitFor()
  await page.locator("#cancel").click()
  assert.deepEqual(errors,[])
}
;(async()=>{
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM,
    args:["--headless=new","--disable-background-networking","--disable-component-update","--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]})
  try { await run(browser) } finally { await browser.close() }
})()
