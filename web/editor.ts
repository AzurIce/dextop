import {Card, Slot, clamp, place, restore, size} from "./layout.js"

type View = Card & {frame: HTMLElement, panel: HTMLElement, title: string}
const button = (id: string) => document.querySelector<HTMLButtonElement>("#" + id)!

// Some browsers also emit a click after a long press. Only veto invalid
// touches here. All actions, including taps, still use the native button click.
function guardToolbar(tools: HTMLElement) {
  let tap: {button: HTMLButtonElement, start: Touch, time: number} | undefined
  const cancel = () => { tap = undefined }
  for (const type of ["blur", "scroll", "pointercancel", "touchcancel"]) {
    window.addEventListener(type, cancel)
  }
  window.addEventListener("touchstart", event => {
    const button = event.target
    tap = event.touches.length === 1 && button instanceof HTMLButtonElement && tools.contains(button)
      ? {button, start: event.touches[0], time: event.timeStamp} : undefined
  }, {passive: true, capture: true})
  function inside(point: Touch) {
    return tap && point.identifier === tap.start.identifier &&
      Math.hypot(point.clientX - tap.start.clientX, point.clientY - tap.start.clientY) <= 6 &&
      tap.button.contains(document.elementFromPoint(point.clientX, point.clientY))
  }
  tools.addEventListener("touchmove", event => {
    if (!inside(event.changedTouches[0])) cancel()
  }, {passive: true})
  tools.addEventListener("touchend", event => {
    if (event.cancelable && (!tap || event.timeStamp - tap.time > 500 || !inside(event.changedTouches[0]))) {
      event.preventDefault()
    }
    cancel()
  }, {passive: false})
}

export function createGrid() {
  const main = document.querySelector("main")!
  const tools = document.querySelector<HTMLElement>(".dx-tools")!
  guardToolbar(tools)
  const notice = tools.querySelector("span")!
  const dialog = document.querySelector<HTMLDialogElement>("#adjust")!
  const mobile = matchMedia("(max-width: 760px)")
  const views = new Map<string, View>()
  const cards = () => [...views.values()]
  let columns: 2 | 12 = mobile.matches ? 2 : 12
  let saved: Slot[] = []
  let draft: Slot[] | undefined
  let undo: Slot[] | undefined
  let selected: View
  let abortDrag: (() => void) | undefined
  const storageKey = "dextop-layout"
  const pending = new Map<number, Slot[]>()
  function readLayouts() {
    const stored = JSON.parse(localStorage.getItem(storageKey) || "null")
    const layouts: Record<number, Slot[]> = {}
    for (const mode of [2, 12]) {
      if (Array.isArray(stored?.[mode])) layouts[mode] = restore(cards(), mode, stored[mode])
    }
    return layouts
  }
  const hint = () => "仅本设备 · " + (columns === 2 ? "手机" : "桌面") + " · 点击卡名微调"
  const slot = (view: View) => draft!.find(p => p.key === view.key)!

  function render(layout: Slot[]) {
    main.style.setProperty("--columns", String(columns))
    const manualRows = new Set(layout.filter(p => p.h).map(p => p.row))
    for (const {key, x, row, w, h} of layout) {
      const {panel, frame} = views.get(key)!
      frame.style.gridColumn = (x + 1) + " / span " + w
      frame.style.gridRow = String(row + 1)
      frame.style.order = String(row * columns + x)
      frame.style.alignSelf = manualRows.has(row) ? "start" : "stretch"
      frame.style.minHeight = h ? "calc(" + h + "px + var(--edit-height, 0px) + 2px)" : ""
      if (h) panel.style.setProperty("--dx-card-height", h + "px")
      else panel.style.removeProperty("--dx-card-height")
    }
  }

  function load() {
    try { saved = readLayouts()[columns] ?? restore(cards(), columns) }
    catch { saved = restore(cards(), columns) }
    render(saved)
  }

  function editing(active: boolean) {
    abortDrag?.()
    draft = active ? pending.get(columns) ?? saved : undefined
    if (!active) pending.clear()
    undo = undefined
    button("reset").textContent = "恢复默认"
    button("edit").hidden = active
    tools.hidden = !active
    main.classList.toggle("editing", active)
    notice.textContent = hint()
    for (const {panel} of views.values()) panel.inert = active
    render(draft ?? saved)
    button(active ? "save" : "edit").focus({preventScroll:true})
  }

  button("edit").onclick = () => editing(true)
  button("cancel").onclick = () => editing(false)
  button("reset").onclick = () => {
    abortDrag?.()
    if (undo) { draft = undo; undo = undefined }
    else { undo = draft; draft = restore(cards(), columns) }
    button("reset").textContent = undo ? "撤销恢复" : "恢复默认"
    notice.textContent = hint()
    render(draft)
  }
  button("save").onclick = () => {
    abortDrag?.()
    pending.set(columns, draft!)
    try {
      let layouts: Record<number, Slot[]>
      try { layouts = readLayouts() } catch { layouts = {} }
      for (const [mode, layout] of pending) layouts[mode] = layout
      localStorage.setItem(storageKey, JSON.stringify(layouts))
    }
    catch {
      notice.textContent = "未保存 · 请允许本设备存储后重试"
      return
    }
    saved = draft!
    editing(false)
  }
  document.addEventListener("keydown", e => {
    if (draft && e.key === "Escape" && !dialog.open) editing(false)
  })
  window.addEventListener("resize", () => abortDrag?.())
  mobile.onchange = () => {
    abortDrag?.()
    dialog.close()
    if (draft) pending.set(columns, draft)
    columns = mobile.matches ? 2 : 12
    load()
    if (draft) editing(true)
  }

  function change(view: View, base: Slot[], next: Slot) {
    next.w = clamp(next.w, size(view, columns).minimum, columns)
    next.x = clamp(next.x, 0, columns - next.w)
    next.row = clamp(next.row, 0, base.at(-1)!.row + 1)
    next.h = next.h < 48 ? 0 : Math.min(1600, next.h)
    draft = place(base, next, columns)
    render(draft)
    describe(view)
  }

  function describe(view: View) {
    const {row, x, w, h} = slot(view)
    const info = "第 " + (row + 1) + " 行，第 " + (x + 1) + " 列 · 宽 " + w + " 列 · " + (h ? "高 " + h + "px" : "自动高度")
    if (dialog.open) dialog.querySelector("p")!.textContent = info
    else notice.textContent = "本设备 · " + view.title + " · " + info
  }

  function contentHeight(view: View) {
    return view.frame.clientHeight - view.frame.querySelector<HTMLElement>(".move")!.offsetHeight
  }

  function adjust(view: View, key: string, resize: boolean) {
    const p = {...slot(view)}
    const dx = Number(key === "Right") - Number(key === "Left")
    const dy = Number(key === "Down") - Number(key === "Up")
    if (resize) {
      p.w += dx
      if (dy && (p.h || dy > 0)) p.h = (p.h || contentHeight(view)) + dy * 32
    } else {
      p.x += dx
      p.row += dy
    }
    change(view, draft!, p)
    if (!dialog.open) view.frame.scrollIntoView({block:"nearest"})
  }

  for (const control of dialog.querySelectorAll<HTMLButtonElement>("[data-key]")) {
    control.onclick = () => adjust(selected, control.dataset.key!, control.hasAttribute("data-size"))
  }
  button("auto").onclick = () => change(selected, draft!, {...slot(selected), h: 0})
  button("done").onclick = () => dialog.close()
  dialog.onclose = () => selected.frame.scrollIntoView({block:"nearest"})

  function bind(handle: HTMLButtonElement, view: View, resize: boolean) {
    const label = (resize ? "调整大小" : "移动") + " · " + view.title
    handle.setAttribute("aria-label", label)
    handle.title = label + "（拖动或方向键，点击微调）"
    handle.onkeydown = e => {
      if (!e.key.startsWith("Arrow") || abortDrag) return
      e.preventDefault()
      adjust(view, e.key.slice(5), resize)
    }
    // Chromium can treat a quick drag as a fling and swallow the next tap.
    // Consume movement at the handle only, leaving taps and native clicks intact.
    handle.addEventListener("touchmove", event => {
      if (event.cancelable) event.preventDefault()
    }, {passive: false})
    let moved = false
    handle.onclick = e => {
      if (!draft || (moved && e.detail)) return
      selected = view
      dialog.querySelector("strong")!.textContent = view.title
      dialog.showModal()
      describe(view)
    }
    handle.onpointerdown = e => {
      if (!draft || abortDrag || !e.isPrimary || e.button !== 0) return
      moved = false
      const base = draft
      const start = slot(view)
      const height = contentHeight(view)
      const step = (main.clientWidth + parseFloat(getComputedStyle(main).columnGap)) / columns
      // Freeze hit testing before preview reflows other rows.
      const tops = new Map<number, number>()
      for (const p of base) tops.set(p.row, views.get(p.key)!.frame.getBoundingClientRect().top + scrollY)
      tops.set(base.at(-1)!.row + 1, Math.max(...cards().map(v => v.frame.getBoundingClientRect().bottom)) + scrollY + 12)
      const y = e.pageY
      let pointer = e, frame = 0
      let lastX = 0, lastY = 0
      handle.setPointerCapture(e.pointerId)
      const preview = () => {
        const dx = Math.round((pointer.clientX - e.clientX) / step)
        const delta = pointer.clientY + scrollY - y
        const dy = Math.round(delta / 16)
        if (lastX === dx && lastY === dy) return
        lastX = dx
        lastY = dy
        const next = {...start}
        if (resize) {
          next.w += dx
          if (dy) next.h = dy < 0 && !start.h ? 0 : height + dy * 16
        } else {
          next.x += dx
          const top = tops.get(start.row)! + delta
          for (const [row, pos] of tops) {
            if (Math.abs(top - pos) < Math.abs(top - tops.get(next.row)!)) next.row = row
          }
        }
        change(view, base, next)
      }
      const tick = () => {
        const edge = tools.getBoundingClientRect().bottom + 24
        const speed = pointer.clientY < edge ? pointer.clientY - edge : Math.max(0, pointer.clientY - innerHeight + 60)
        if (speed) scrollBy(0, clamp(speed / 4, -18, 18))
        preview()
        frame = requestAnimationFrame(tick)
      }
      const finish = (cancel: boolean) => {
        cancelAnimationFrame(frame)
        handle.onpointermove = handle.onpointerup = handle.onpointercancel = handle.onlostpointercapture = null
        handle.releasePointerCapture(e.pointerId)
        view.frame.classList.remove("preview")
        abortDrag = undefined
        if (cancel) { draft = base; render(base) }
      }
      abortDrag = () => finish(true)
      handle.onpointermove = event => {
        if (event.pointerId !== e.pointerId) return
        pointer = event
        if (!moved && Math.hypot(event.clientX - e.clientX, event.clientY - e.clientY) >= 5) {
          moved = true
          view.frame.classList.add("preview")
          tick()
        }
      }
      handle.onpointerup = event => {
        if (event.pointerId !== e.pointerId) return
        pointer = event
        if (moved) preview()
        finish(false)
      }
      handle.onpointercancel = handle.onlostpointercapture = event => {
        if (event.pointerId === e.pointerId) finish(true)
      }
    }
  }

  return {
    add(panel: HTMLElement, full: boolean) {
      const key = panel.dataset.dextopInstance + "/" + panel.id
      const hints = (panel.constructor as {dextopCard?: Card["hints"]}).dextopCard
      const title = typeof hints?.title === "string" && hints.title.trim() ? hints.title.trim().slice(0, 32) : panel.id
      const frame = document.createElement("article")
      frame.className = "dx-card"
      frame.innerHTML = '<button class="move"><span></span></button><button class="resize">◢</button>'
      frame.querySelector("span")!.textContent = title
      const view = {frame, panel, title, key, hints, full}
      views.set(key, view)
      bind(frame.querySelector(".move")!, view, false)
      bind(frame.querySelector(".resize")!, view, true)
      frame.append(panel)
    },
    start() {
      load()
      main.append(...cards().map(view => view.frame))
      button("edit").disabled = false
    }
  }
}
