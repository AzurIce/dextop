import {
  CardSpec,
  DeviceLayout,
  DeviceMode,
  SPAN_LABELS,
  STORAGE_KEY,
  Span,
  clamp,
  defaultLayout,
  moveCard,
  moveCardBy,
  normalizeCardSpec,
  readStorage,
  serializeStorage,
  setCardSpan,
  snapSpan,
  stepSpan,
} from "./layout.js"

export interface WidgetMeta {
  id: string
  instance: string
  role?: "card" | "toolbar"
  default_span?: number
  allowed_spans?: number[]
  full_width?: boolean
  config?: Record<string, unknown>
}

interface View {
  key: string
  title: string
  spec: CardSpec
  frame: HTMLElement
  panel: HTMLElement
  grip: HTMLButtonElement
  edge: HTMLElement
  sizeButtons: HTMLButtonElement[]
}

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
    const target = event.target instanceof Element ? event.target.closest("button") : null
    tap = event.touches.length === 1 && target instanceof HTMLButtonElement && tools.contains(target)
      ? {button: target, start: event.touches[0], time: event.timeStamp} : undefined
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

function distToRect(x: number, y: number, rect: DOMRect) {
  const dx = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0
  const dy = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0
  return Math.hypot(dx, dy)
}

export function createGrid() {
  const toolbars = document.querySelector<HTMLElement>(".dx-toolbars")!
  const grid = document.querySelector<HTMLElement>("#grid")!
  const tools = document.querySelector<HTMLElement>(".dx-tools")!
  guardToolbar(tools)
  const notice = tools.querySelector<HTMLElement>(".dx-tools-msg")!
  const mobile = matchMedia("(max-width: 760px)")
  const views = new Map<string, View>()
  const specs = () => [...views.values()].map(v => v.spec)
  let mode: DeviceMode = mobile.matches ? "mobile" : "desktop"
  let saved: DeviceLayout = {order: [], spans: {}}
  let draft: DeviceLayout | undefined
  let undo: DeviceLayout | undefined
  let abortDrag: (() => void) | undefined
  const pending = new Map<DeviceMode, DeviceLayout>()

  function readLayouts() {
    return readStorage(localStorage.getItem(STORAGE_KEY), specs())
  }

  function hint() {
    const count = views.size
    return mode === "mobile"
      ? `编辑模式（手机 · 仅本设备）：拖动卡片上下排序 · 共 ${count} 张卡片`
      : `编辑模式（桌面 · 仅本设备）：拖动卡片排序 · 点胶囊或拖右侧边条调宽 · 共 ${count} 张卡片`
  }

  function render(layout: DeviceLayout) {
    grid.dataset.mode = mode
    layout.order.forEach((key, index) => {
      const view = views.get(key)
      if (!view) return
      const span = layout.spans[key] ?? view.spec.defaultSpan
      view.frame.style.order = String(index)
      view.frame.dataset.span = String(span)
      for (const btn of view.sizeButtons) {
        const active = Number(btn.dataset.setSpan) === span
        btn.classList.toggle("active", active)
        btn.setAttribute("aria-pressed", String(active))
      }
    })
  }

  function load() {
    try {
      saved = readLayouts()[mode] ?? defaultLayout(specs())
    } catch {
      saved = defaultLayout(specs())
    }
    render(saved)
  }

  function announce(view: View) {
    if (!draft) return
    const pos = draft.order.indexOf(view.key) + 1
    const span = draft.spans[view.key] ?? view.spec.defaultSpan
    notice.textContent = mode === "mobile"
      ? `${view.title} · 第 ${pos} / ${draft.order.length} 位`
      : `${view.title} · 第 ${pos} / ${draft.order.length} 位 · 宽 ${SPAN_LABELS[span]}`
  }

  function editing(active: boolean) {
    abortDrag?.()
    draft = active ? pending.get(mode) ?? {order: [...saved.order], spans: {...saved.spans}} : undefined
    if (!active) pending.clear()
    undo = undefined
    button("reset").textContent = "恢复默认"
    button("edit").hidden = active
    tools.hidden = !active
    grid.classList.toggle("editing", active)
    notice.textContent = hint()
    for (const {panel} of views.values()) panel.inert = active
    render(draft ?? saved)
    button(active ? "save" : "edit").focus({preventScroll: true})
  }

  button("edit").onclick = () => {
    if (views.size) editing(true)
  }
  button("cancel").onclick = () => editing(false)
  button("reset").onclick = () => {
    abortDrag?.()
    if (undo) {
      draft = undo
      undo = undefined
    } else {
      undo = draft
      draft = defaultLayout(specs())
    }
    button("reset").textContent = undo ? "撤销恢复" : "恢复默认"
    notice.textContent = hint()
    render(draft!)
  }
  button("save").onclick = () => {
    abortDrag?.()
    pending.set(mode, draft!)
    try {
      let layouts: Partial<Record<DeviceMode, DeviceLayout>>
      try {
        layouts = readLayouts()
      } catch {
        layouts = {}
      }
      for (const [device, layout] of pending) layouts[device] = layout
      localStorage.setItem(STORAGE_KEY, serializeStorage(layouts))
    } catch {
      notice.textContent = "未保存 · 请允许本设备存储后重试"
      return
    }
    saved = draft!
    editing(false)
  }

  document.addEventListener("keydown", e => {
    if (draft && e.key === "Escape") {
      e.preventDefault()
      editing(false)
    }
  })

  window.addEventListener("resize", () => abortDrag?.())
  mobile.onchange = () => {
    abortDrag?.()
    if (draft) pending.set(mode, draft)
    mode = mobile.matches ? "mobile" : "desktop"
    load()
    if (draft) editing(true)
  }

  function findDropTarget(dragKey: string, x: number, y: number): string | null {
    const pad = 7
    let ownRect: DOMRect | undefined
    let bestKey: string | null = null
    let bestDist = Infinity
    for (const view of views.values()) {
      const rect = view.frame.getBoundingClientRect()
      if (view.key === dragKey) {
        ownRect = rect
        continue
      }
      if (x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad) {
        return view.key
      }
      const d = distToRect(x, y, rect)
      if (d < bestDist) {
        bestDist = d
        bestKey = view.key
      }
    }
    if (ownRect && x >= ownRect.left && x <= ownRect.right && y >= ownRect.top && y <= ownRect.bottom) {
      return null
    }
    return bestKey
  }

  function bindReorder(view: View) {
    const {frame, grip} = view

    // Keyboard reorder + span adjustment on the pill grip button
    grip.onkeydown = e => {
      if (!draft || abortDrag) return
      if (e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        if (mode === "mobile" || view.spec.allowedSpans.length <= 1) return
        e.preventDefault()
        const cur = draft.spans[view.key] ?? view.spec.defaultSpan
        const next = stepSpan(cur, view.spec.allowedSpans, e.key === "ArrowRight" ? 1 : -1)
        draft = setCardSpan(draft, view.spec, next)
        render(draft)
        announce(view)
        return
      }
      if (e.key === "[" || e.key === "-" || e.key === "]" || e.key === "+") {
        if (mode === "mobile" || view.spec.allowedSpans.length <= 1) return
        e.preventDefault()
        const cur = draft.spans[view.key] ?? view.spec.defaultSpan
        const next = stepSpan(cur, view.spec.allowedSpans, e.key === "]" || e.key === "+" ? 1 : -1)
        draft = setCardSpan(draft, view.spec, next)
        render(draft)
        announce(view)
        return
      }
      if (e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "ArrowDown" || e.key === "ArrowRight") {
        e.preventDefault()
        const delta = e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 1
        draft = moveCardBy(draft, view.key, delta)
        render(draft)
        grip.focus({preventScroll: true})
        frame.scrollIntoView({block: "nearest"})
        announce(view)
      }
    }

    // Prevent Chromium from turning a quick touch drag into a fling that swallows the next tap on #save.
    frame.addEventListener("touchmove", event => {
      if (!draft) return
      if (event.target instanceof Element && event.target.closest(".dx-size-btn")) return
      if (event.cancelable) event.preventDefault()
    }, {passive: false})

    frame.addEventListener("pointerdown", e => {
      if (!draft || abortDrag || !e.isPrimary || e.button !== 0) return
      if (e.target instanceof Element && e.target.closest(".dx-size-btn, .dx-edge-handle")) return

      let moved = false
      let targetKey: string | null = null
      let pointer = e
      let raf = 0

      try {
        frame.setPointerCapture(e.pointerId)
      } catch {
        // Ignore if pointer capture is unavailable.
      }

      const clearOver = () => {
        for (const v of views.values()) v.frame.classList.remove("drag-over")
      }

      const updateTarget = () => {
        const next = findDropTarget(view.key, pointer.clientX, pointer.clientY)
        if (next === targetKey) return
        clearOver()
        targetKey = next
        if (targetKey) {
          const targetView = views.get(targetKey)
          targetView?.frame.classList.add("drag-over")
          if (targetView) notice.textContent = `移动到「${targetView.title}」位置`
        } else {
          notice.textContent = `拖动「${view.title}」到目标卡片`
        }
      }

      const tick = () => {
        const edge = tools.getBoundingClientRect().bottom + 24
        const speed = pointer.clientY < edge
          ? pointer.clientY - edge
          : Math.max(0, pointer.clientY - innerHeight + 60)
        if (speed) scrollBy(0, clamp(speed / 4, -18, 18))
        updateTarget()
        raf = requestAnimationFrame(tick)
      }

      const onMove = (event: PointerEvent) => {
        if (event.pointerId !== e.pointerId) return
        pointer = event
        if (!moved && Math.hypot(event.clientX - e.clientX, event.clientY - e.clientY) >= 5) {
          moved = true
          frame.classList.add("dragging")
          tick()
        }
      }

      const finish = (cancel: boolean) => {
        cancelAnimationFrame(raf)
        frame.removeEventListener("pointermove", onMove)
        frame.removeEventListener("pointerup", onUp)
        frame.removeEventListener("pointercancel", onCancel)
        frame.removeEventListener("lostpointercapture", onCancel)
        try {
          if (frame.hasPointerCapture(e.pointerId)) frame.releasePointerCapture(e.pointerId)
        } catch {
          // Ignore release errors.
        }
        frame.classList.remove("dragging")
        clearOver()
        abortDrag = undefined
        if (!cancel && moved && draft && targetKey && targetKey !== view.key) {
          draft = moveCard(draft, view.key, targetKey)
          render(draft)
          announce(view)
        } else if (draft) {
          notice.textContent = hint()
        }
      }

      const onUp = (event: PointerEvent) => {
        if (event.pointerId !== e.pointerId) return
        pointer = event
        if (moved) updateTarget()
        finish(false)
      }

      const onCancel = (event: PointerEvent) => {
        if (event.pointerId === e.pointerId) finish(true)
      }

      abortDrag = () => finish(true)
      frame.addEventListener("pointermove", onMove)
      frame.addEventListener("pointerup", onUp)
      frame.addEventListener("pointercancel", onCancel)
      frame.addEventListener("lostpointercapture", onCancel)
    })
  }

  function bindEdgeResize(view: View) {
    const {edge, spec} = view
    if (spec.allowedSpans.length <= 1) return

    edge.addEventListener("touchmove", event => {
      if (draft && event.cancelable) event.preventDefault()
    }, {passive: false})

    edge.addEventListener("pointerdown", e => {
      if (!draft || abortDrag || mode === "mobile" || !e.isPrimary || e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()

      const startX = e.clientX
      const startSpan: Span = draft.spans[view.key] ?? spec.defaultSpan
      const gap = parseFloat(getComputedStyle(grid).columnGap) || 14
      const colW = (grid.clientWidth + gap) / 12
      edge.classList.add("resizing")
      try {
        edge.setPointerCapture(e.pointerId)
      } catch {
        // Ignore capture failure.
      }

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId || !draft) return
        const deltaCols = Math.round((ev.clientX - startX) / colW)
        const best = snapSpan(startSpan + deltaCols, spec.allowedSpans)
        if (best !== draft.spans[view.key]) {
          draft = setCardSpan(draft, spec, best)
          render(draft)
          announce(view)
        }
      }

      const finish = (cancel: boolean) => {
        edge.removeEventListener("pointermove", onMove)
        edge.removeEventListener("pointerup", onUp)
        edge.removeEventListener("pointercancel", onCancel)
        edge.removeEventListener("lostpointercapture", onCancel)
        try {
          if (edge.hasPointerCapture(e.pointerId)) edge.releasePointerCapture(e.pointerId)
        } catch {
          // Ignore release errors.
        }
        edge.classList.remove("resizing")
        abortDrag = undefined
        if (cancel && draft) {
          draft = setCardSpan(draft, spec, startSpan)
          render(draft)
          notice.textContent = hint()
        }
      }

      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId === e.pointerId) finish(false)
      }

      const onCancel = (ev: PointerEvent) => {
        if (ev.pointerId === e.pointerId) finish(true)
      }

      abortDrag = () => finish(true)
      edge.addEventListener("pointermove", onMove)
      edge.addEventListener("pointerup", onUp)
      edge.addEventListener("pointercancel", onCancel)
      edge.addEventListener("lostpointercapture", onCancel)
    })
  }

  return {
    add(panel: HTMLElement, widget: WidgetMeta) {
      if (widget.role === "toolbar") {
        toolbars.hidden = false
        toolbars.append(panel)
        return
      }
      const key = widget.instance + "/" + widget.id
      const hints = (panel.constructor as {dextopCard?: {title?: string}}).dextopCard
      const configTitle = typeof widget.config?.title === "string" && widget.config.title.trim()
        ? widget.config.title.trim()
        : ""
      const hintTitle = typeof hints?.title === "string" && hints.title.trim()
        ? hints.title.trim()
        : ""
      const title = (configTitle || hintTitle || widget.id).slice(0, 32)
      const spec = normalizeCardSpec(key, widget.default_span, widget.allowed_spans, widget.full_width)

      const frame = document.createElement("article")
      frame.className = "dx-card"
      frame.dataset.cardKey = key
      frame.dataset.span = String(spec.defaultSpan)

      const pill = document.createElement("div")
      pill.className = "dx-edit-pill"

      const grip = document.createElement("button")
      grip.type = "button"
      grip.className = "dx-pill-grip"
      grip.setAttribute("aria-label", `移动或调整卡片 · ${title}`)
      grip.title = `拖动或方向键排序${spec.allowedSpans.length > 1 ? "，Shift+左右方向键调整列宽" : ""}`
      grip.textContent = "⠿ "
      const titleSpan = document.createElement("span")
      titleSpan.textContent = title
      grip.append(titleSpan)
      pill.append(grip)

      const sizeButtons: HTMLButtonElement[] = []
      if (spec.allowedSpans.length > 1) {
        const sep = document.createElement("span")
        sep.className = "dx-pill-sep"
        sep.setAttribute("aria-hidden", "true")
        pill.append(sep)
        for (const s of spec.allowedSpans) {
          const btn = document.createElement("button")
          btn.type = "button"
          btn.className = "dx-size-btn"
          btn.dataset.setSpan = String(s)
          btn.textContent = SPAN_LABELS[s]
          btn.setAttribute("aria-label", `${title} 宽度设为 ${SPAN_LABELS[s]}`)
          btn.setAttribute("aria-pressed", String(s === spec.defaultSpan))
          btn.addEventListener("click", e => {
            e.stopPropagation()
            if (!draft) return
            draft = setCardSpan(draft, spec, s)
            render(draft)
            announce(view)
          })
          pill.append(btn)
          sizeButtons.push(btn)
        }
      }

      const edge = document.createElement("div")
      edge.className = "dx-edge-handle"
      edge.title = "左右拖动调整列宽"
      edge.setAttribute("aria-hidden", "true")
      if (spec.allowedSpans.length <= 1) edge.hidden = true

      frame.append(pill, panel, edge)
      const view: View = {key, title, spec, frame, panel, grip, edge, sizeButtons}
      views.set(key, view)
      bindReorder(view)
      bindEdgeResize(view)
    },
    start() {
      load()
      grid.append(...[...views.values()].map(v => v.frame))
      button("edit").disabled = views.size === 0
    },
  }
}
