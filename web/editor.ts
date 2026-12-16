import {
  CardItem,
  CatalogItem,
  ConfigField,
  DeviceLayoutV3,
  DeviceMode,
  LayoutDocV3,
  PersistenceMode,
  SPAN_LABELS,
  STORAGE_KEY,
  Span,
  ToolbarItem,
  addCard,
  addToolbar,
  catalogKey,
  clamp,
  cloneDeviceLayout,
  cloneLayoutDoc,
  generateItemId,
  mergeConfig,
  moveCard,
  moveCardBy,
  normalizeLayoutDoc,
  removeCard,
  removeToolbar,
  resolveAllowedSpans,
  sanitizeConfig,
  sanitizeTitle,
  serializeLayout,
  setCardSpan,
  snapSpan,
  stepSpan,
  updateCard,
  updateToolbar,
} from "./layout.js"

export interface Panel extends HTMLElement {
  data: unknown
  config: Record<string, unknown>
  instance: string
}

export interface Poller {
  register(instance: string, query: string, refreshMs: number, panel: Panel): void
  unregister(instance: string, query: string, panel: Panel): void
}

export interface ComposerOptions {
  catalog: CatalogItem[]
  catalogMap: Map<string, CatalogItem>
  initialLayout: LayoutDocV3
  seedLayout: LayoutDocV3
  persistence: PersistenceMode
  loadModule: (modulePath: string) => Promise<void>
  poller: Poller
}

interface CardView {
  id: string
  item: CatalogItem
  allowedSpans: Span[]
  title: string
  frame: HTMLElement
  panel: Panel
  grip: HTMLButtonElement
  titleSpan: HTMLSpanElement
  edge: HTMLElement
  sizeButtons: HTMLButtonElement[]
  appliedConfigJson: string
}

interface ToolbarView {
  id: string
  item: CatalogItem
  wrapper: HTMLElement
  panel: Panel
  appliedConfigJson: string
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

export function createComposer(opts: ComposerOptions) {
  const {catalog, catalogMap, persistence, loadModule, poller} = opts
  const toolbarsEl = document.querySelector<HTMLElement>(".dx-toolbars")!
  const grid = document.querySelector<HTMLElement>("#grid")!
  const emptyEl = document.querySelector<HTMLElement>("#empty-state")!
  const tools = document.querySelector<HTMLElement>(".dx-tools")!
  const notice = tools.querySelector<HTMLElement>(".dx-tools-msg")!
  const catalogModal = document.querySelector<HTMLElement>("#catalog-modal")!
  const catalogBody = document.querySelector<HTMLElement>("#catalog-modal-body")!
  const configModal = document.querySelector<HTMLElement>("#config-modal")!
  const configTitle = document.querySelector<HTMLElement>("#config-modal-title")!
  const configBody = document.querySelector<HTMLElement>("#config-modal-body")!
  const configResetBtn = button("config-reset")
  const configDoneBtn = button("config-done")

  guardToolbar(tools)

  const mobile = matchMedia("(max-width: 760px)")
  let mode: DeviceMode = mobile.matches ? "mobile" : "desktop"
  let seedLayout: LayoutDocV3 = cloneLayoutDoc(opts.seedLayout)
  let committed: LayoutDocV3 = cloneLayoutDoc(opts.initialLayout)
  let draftDoc: LayoutDocV3 | undefined
  let undoDevice: DeviceLayoutV3 | undefined
  let abortDrag: (() => void) | undefined
  let activeConfigTarget: {kind: "card" | "toolbar", id: string} | undefined
  let busy = false

  const mountedCards = new Map<string, CardView>()
  const mountedToolbars = new Map<string, ToolbarView>()

  function currentLayout(): DeviceLayoutV3 {
    return draftDoc ? draftDoc[mode] : committed[mode]
  }

  function allActiveIds(): Set<string> {
    const ids = new Set<string>()
    const doc = draftDoc ?? committed
    for (const view of [doc.desktop, doc.mobile]) {
      for (const t of view.toolbars) ids.add(t.id)
      for (const c of view.cards) ids.add(c.id)
    }
    return ids
  }

  function resolveCardTitle(card: CardItem, item: CatalogItem, panel: HTMLElement): string {
    const custom = card.title.trim()
    if (custom) return custom.slice(0, 32)
    if (item.title.trim()) return item.title.trim().slice(0, 32)
    const hints = (panel.constructor as {dextopCard?: {title?: string}}).dextopCard
    if (typeof hints?.title === "string" && hints.title.trim()) return hints.title.trim().slice(0, 32)
    return card.id.slice(0, 32)
  }

  function syncLabel(): string {
    return persistence === "server" ? "服务端已同步" : "仅本设备"
  }

  function hint(): string {
    const count = currentLayout().cards.length
    const deviceLabel = mode === "mobile" ? "手机" : "桌面"
    return `编辑模式（${deviceLabel} · ${syncLabel()}）：共 ${count} 张卡片`
  }

  function announce(view: CardView) {
    if (!draftDoc) return
    const layout = draftDoc[mode]
    const pos = layout.cards.findIndex(c => c.id === view.id) + 1
    const card = layout.cards[pos - 1]
    if (!card) return
    notice.textContent = mode === "mobile"
      ? `${view.title} · 第 ${pos} / ${layout.cards.length} 位`
      : `${view.title} · 第 ${pos} / ${layout.cards.length} 位 · 宽 ${SPAN_LABELS[card.span]}`
  }

  function disposeCard(view: CardView) {
    view.frame.remove()
    poller.unregister(view.item.instance, view.item.query, view.panel)
  }

  function disposeToolbar(view: ToolbarView) {
    view.wrapper.remove()
    poller.unregister(view.item.instance, view.item.query, view.panel)
  }

  function closeModals() {
    catalogModal.hidden = true
    configModal.hidden = true
    activeConfigTarget = undefined
  }

  function updateEmptyState(layout: DeviceLayoutV3) {
    const empty = layout.cards.length === 0 && layout.toolbars.length === 0
    emptyEl.hidden = !empty
    if (empty) {
      emptyEl.textContent = draftDoc
        ? "暂无卡片，点击顶部「+ 添加卡片」开始编排"
        : "当前视图暂无卡片，点击右上角「编辑布局」添加"
    }
  }

  async function createCardView(card: CardItem, item: CatalogItem): Promise<CardView> {
    await loadModule(item.module)
    if (!customElements.get(item.element)) throw Error(`组件未注册: ${item.element}`)

    const merged = mergeConfig(item.config_schema, card.config)
    const panel = document.createElement(item.element) as Panel
    panel.id = card.id
    panel.instance = item.instance
    panel.dataset.instance = item.instance
    panel.dataset.dextopInstance = item.instance
    panel.dataset.dextopWidget = card.id
    panel.dataset.cardId = card.id
    panel.dataset.cardTitle = card.title
    panel.config = merged
    panel.inert = Boolean(draftDoc)

    const allowedSpans = resolveAllowedSpans(item)
    const title = resolveCardTitle(card, item, panel)

    const frame = document.createElement("article")
    frame.className = "dx-card"
    frame.dataset.cardKey = `${item.instance}/${card.id}`
    frame.dataset.cardId = card.id
    frame.dataset.span = String(card.span)

    const pill = document.createElement("div")
    pill.className = "dx-edit-pill"

    const grip = document.createElement("button")
    grip.type = "button"
    grip.className = "dx-pill-grip"
    grip.setAttribute("aria-label", `移动或调整卡片 · ${title}`)
    grip.title = `拖动或方向键排序${allowedSpans.length > 1 ? "，Shift+左右方向键调整列宽" : ""}`
    grip.textContent = "⠿ "
    const titleSpan = document.createElement("span")
    titleSpan.textContent = title
    grip.append(titleSpan)
    pill.append(grip)

    const sizeButtons: HTMLButtonElement[] = []
    if (allowedSpans.length > 1) {
      const sep = document.createElement("span")
      sep.className = "dx-pill-sep dx-size-sep"
      sep.setAttribute("aria-hidden", "true")
      pill.append(sep)
      for (const s of allowedSpans) {
        const btn = document.createElement("button")
        btn.type = "button"
        btn.className = "dx-size-btn"
        btn.dataset.setSpan = String(s)
        btn.textContent = SPAN_LABELS[s]
        btn.setAttribute("aria-label", `${title} 宽度设为 ${SPAN_LABELS[s]}`)
        btn.setAttribute("aria-pressed", String(s === card.span))
        btn.addEventListener("click", e => {
          e.stopPropagation()
          if (!draftDoc) return
          draftDoc[mode] = setCardSpan(draftDoc[mode], card.id, s, allowedSpans)
          applyVisualOrderAndSpans(draftDoc[mode])
          announce(view)
        })
        pill.append(btn)
        sizeButtons.push(btn)
      }
    }

    const actionSep = document.createElement("span")
    actionSep.className = "dx-pill-sep"
    actionSep.setAttribute("aria-hidden", "true")
    pill.append(actionSep)

    const cfgBtn = document.createElement("button")
    cfgBtn.type = "button"
    cfgBtn.className = "dx-pill-action dx-config-btn"
    cfgBtn.textContent = "⚙"
    cfgBtn.title = "配置卡片"
    cfgBtn.setAttribute("aria-label", `配置 ${title}`)
    cfgBtn.addEventListener("click", e => {
      e.stopPropagation()
      if (!draftDoc) return
      openConfigModal("card", card.id)
    })
    pill.append(cfgBtn)

    const removeBtn = document.createElement("button")
    removeBtn.type = "button"
    removeBtn.className = "dx-pill-action danger dx-remove-btn"
    removeBtn.textContent = "×"
    removeBtn.title = "移除卡片"
    removeBtn.setAttribute("aria-label", `移除 ${title}`)
    removeBtn.addEventListener("click", e => {
      e.stopPropagation()
      if (!draftDoc) return
      abortDrag?.()
      draftDoc[mode] = removeCard(draftDoc[mode], card.id)
      void syncView(draftDoc[mode])
      notice.textContent = `已移除「${view.title}」`
    })
    pill.append(removeBtn)

    const edge = document.createElement("div")
    edge.className = "dx-edge-handle"
    edge.title = "左右拖动调整列宽"
    edge.setAttribute("aria-hidden", "true")
    if (allowedSpans.length <= 1) edge.hidden = true

    frame.append(pill, panel, edge)
    const view: CardView = {
      id: card.id,
      item,
      allowedSpans,
      title,
      frame,
      panel,
      grip,
      titleSpan,
      edge,
      sizeButtons,
      appliedConfigJson: JSON.stringify(merged),
    }
    bindReorder(view)
    bindEdgeResize(view)
    return view
  }

  async function createToolbarView(tb: ToolbarItem, item: CatalogItem): Promise<ToolbarView> {
    await loadModule(item.module)
    if (!customElements.get(item.element)) throw Error(`组件未注册: ${item.element}`)

    const merged = mergeConfig(item.config_schema, tb.config)
    const panel = document.createElement(item.element) as Panel
    panel.id = tb.id
    panel.instance = item.instance
    panel.dataset.instance = item.instance
    panel.dataset.dextopInstance = item.instance
    panel.dataset.dextopWidget = tb.id
    panel.dataset.cardId = tb.id
    panel.config = merged
    panel.inert = Boolean(draftDoc)

    const wrapper = document.createElement("div")
    wrapper.className = "dx-toolbar-item"
    wrapper.dataset.toolbarId = tb.id

    const pill = document.createElement("div")
    pill.className = "dx-toolbar-pill"
    const label = document.createElement("span")
    label.className = "dx-toolbar-label"
    label.textContent = item.title || item.widget
    pill.append(label)

    if (item.config_schema.length > 0) {
      const cfgBtn = document.createElement("button")
      cfgBtn.type = "button"
      cfgBtn.className = "dx-pill-action dx-config-btn"
      cfgBtn.textContent = "⚙"
      cfgBtn.title = "配置工具栏"
      cfgBtn.setAttribute("aria-label", `配置 ${item.title}`)
      cfgBtn.addEventListener("click", e => {
        e.stopPropagation()
        if (!draftDoc) return
        openConfigModal("toolbar", tb.id)
      })
      pill.append(cfgBtn)
    }

    const removeBtn = document.createElement("button")
    removeBtn.type = "button"
    removeBtn.className = "dx-pill-action danger dx-remove-btn"
    removeBtn.textContent = "× 移除"
    removeBtn.title = "移除工具栏"
    removeBtn.setAttribute("aria-label", `移除 ${item.title}`)
    removeBtn.addEventListener("click", e => {
      e.stopPropagation()
      if (!draftDoc) return
      draftDoc[mode] = removeToolbar(draftDoc[mode], tb.id)
      void syncView(draftDoc[mode])
      notice.textContent = `已移除「${item.title}」`
    })
    pill.append(removeBtn)

    wrapper.append(pill, panel)
    return {
      id: tb.id,
      item,
      wrapper,
      panel,
      appliedConfigJson: JSON.stringify(merged),
    }
  }

  function applyVisualOrderAndSpans(layout: DeviceLayoutV3) {
    grid.dataset.mode = mode
    layout.cards.forEach((card, index) => {
      const view = mountedCards.get(card.id)
      if (!view) return
      view.frame.style.order = String(index)
      view.frame.dataset.span = String(card.span)
      for (const btn of view.sizeButtons) {
        const active = Number(btn.dataset.setSpan) === card.span
        btn.classList.toggle("active", active)
        btn.setAttribute("aria-pressed", String(active))
      }
    })
  }

  async function syncView(layout: DeviceLayoutV3) {
    const isEditing = Boolean(draftDoc)

    // 1. Reconcile toolbars
    const wantedToolbarIds = new Set(layout.toolbars.map(t => t.id))
    for (const [id, view] of [...mountedToolbars]) {
      if (!wantedToolbarIds.has(id)) {
        mountedToolbars.delete(id)
        disposeToolbar(view)
      }
    }

    const orderedToolbarNodes: HTMLElement[] = []
    const newlyMountedToolbars: ToolbarView[] = []
    for (const tb of layout.toolbars) {
      const item = catalogMap.get(catalogKey(tb.instance, tb.widget))
      if (!item || item.role !== "toolbar") continue
      let view = mountedToolbars.get(tb.id)
      if (!view) {
        view = await createToolbarView(tb, item)
        mountedToolbars.set(tb.id, view)
        newlyMountedToolbars.push(view)
      } else {
        const merged = mergeConfig(item.config_schema, tb.config)
        const nextJson = JSON.stringify(merged)
        if (nextJson !== view.appliedConfigJson) {
          view.appliedConfigJson = nextJson
          view.panel.config = merged
          view.panel.dispatchEvent(new CustomEvent("dextop:config", {
            detail: {config: merged, cardId: tb.id},
          }))
        }
      }
      view.panel.inert = isEditing
      orderedToolbarNodes.push(view.wrapper)
    }
    toolbarsEl.hidden = orderedToolbarNodes.length === 0
    toolbarsEl.classList.toggle("editing", isEditing)
    for (let i = 0; i < orderedToolbarNodes.length; i++) {
      const node = orderedToolbarNodes[i]
      if (toolbarsEl.children[i] !== node) {
        toolbarsEl.insertBefore(node, toolbarsEl.children[i] ?? null)
      }
    }
    for (const view of newlyMountedToolbars) {
      poller.register(view.item.instance, view.item.query, view.item.refresh_ms, view.panel)
    }

    // 2. Reconcile cards
    const wantedCardIds = new Set(layout.cards.map(c => c.id))
    for (const [id, view] of [...mountedCards]) {
      if (!wantedCardIds.has(id)) {
        mountedCards.delete(id)
        disposeCard(view)
      }
    }

    const newlyMountedCards: CardView[] = []
    for (const card of layout.cards) {
      const item = catalogMap.get(catalogKey(card.instance, card.widget))
      if (!item || item.role !== "card") continue
      let view = mountedCards.get(card.id)
      if (!view) {
        view = await createCardView(card, item)
        mountedCards.set(card.id, view)
        newlyMountedCards.push(view)
      } else {
        const merged = mergeConfig(item.config_schema, card.config)
        const nextJson = JSON.stringify(merged)
        const titleChanged = (view.panel.dataset.cardTitle ?? "") !== card.title
        if (nextJson !== view.appliedConfigJson || titleChanged) {
          view.appliedConfigJson = nextJson
          view.panel.dataset.cardTitle = card.title
          view.panel.config = merged
          view.panel.dispatchEvent(new CustomEvent("dextop:config", {
            detail: {config: merged, cardId: card.id},
          }))
        }
        const nextTitle = resolveCardTitle(card, item, view.panel)
        if (nextTitle !== view.title) {
          view.title = nextTitle
          view.titleSpan.textContent = nextTitle
          view.grip.setAttribute("aria-label", `移动或调整卡片 · ${nextTitle}`)
        }
      }
      view.panel.inert = isEditing
      if (view.frame.parentElement !== grid) {
        grid.append(view.frame)
      }
    }
    for (const view of newlyMountedCards) {
      poller.register(view.item.instance, view.item.query, view.item.refresh_ms, view.panel)
    }

    applyVisualOrderAndSpans(layout)
    updateEmptyState(layout)
  }

  function enterEditMode() {
    abortDrag?.()
    closeModals()
    draftDoc = cloneLayoutDoc(committed)
    undoDevice = undefined
    button("reset").textContent = "恢复默认"
    button("edit").hidden = true
    tools.hidden = false
    grid.classList.add("editing")
    toolbarsEl.classList.add("editing")
    notice.textContent = hint()
    void syncView(draftDoc[mode])
    button("save").focus({preventScroll: true})
  }

  function exitEditMode(commitNext?: LayoutDocV3) {
    abortDrag?.()
    closeModals()
    if (commitNext) {
      committed = cloneLayoutDoc(commitNext)
    }
    draftDoc = undefined
    undoDevice = undefined
    button("reset").textContent = "恢复默认"
    button("edit").hidden = false
    tools.hidden = true
    grid.classList.remove("editing")
    toolbarsEl.classList.remove("editing")
    void syncView(committed[mode])
    button("edit").focus({preventScroll: true})
  }

  function openCatalogModal() {
    if (!draftDoc) return
    const layout = draftDoc[mode]
    const grouped = new Map<string, CatalogItem[]>()
    for (const item of catalog) {
      if (!grouped.has(item.instance)) grouped.set(item.instance, [])
      grouped.get(item.instance)!.push(item)
    }

    catalogBody.replaceChildren()
    for (const [instance, items] of grouped) {
      const groupEl = document.createElement("section")
      groupEl.className = "dx-cat-group"

      const head = document.createElement("div")
      head.className = "dx-cat-head"
      const instName = document.createElement("span")
      instName.textContent = instance
      const extTag = document.createElement("span")
      extTag.className = "dx-cat-ext"
      extTag.textContent = items[0]?.extension ?? ""
      head.append(instName, extTag)
      groupEl.append(head)

      const list = document.createElement("div")
      list.className = "dx-cat-list"
      for (const item of items) {
        const row = document.createElement("div")
        row.className = "dx-cat-item"
        row.dataset.catalogKey = catalogKey(item.instance, item.widget)

        const info = document.createElement("div")
        info.className = "dx-cat-info"
        const titleRow = document.createElement("div")
        titleRow.className = "dx-cat-title-row"

        const name = document.createElement("span")
        name.className = "dx-cat-name"
        name.textContent = item.title || item.widget

        const roleTag = document.createElement("span")
        roleTag.className = "dx-cat-tag"
        roleTag.textContent = item.role === "toolbar" ? "工具栏" : "卡片"
        titleRow.append(name, roleTag)

        const existingCount = item.role === "toolbar"
          ? layout.toolbars.filter(t => t.instance === item.instance && t.widget === item.widget).length
          : layout.cards.filter(c => c.instance === item.instance && c.widget === item.widget).length
        if (existingCount > 0) {
          const countTag = document.createElement("span")
          countTag.className = "dx-cat-tag count"
          countTag.textContent = item.role === "toolbar" ? "已添加" : `已添加 ×${existingCount}`
          titleRow.append(countTag)
        }
        info.append(titleRow)

        if (item.description) {
          const desc = document.createElement("div")
          desc.className = "dx-cat-desc"
          desc.textContent = item.description
          info.append(desc)
        }

        const addBtn = document.createElement("button")
        addBtn.type = "button"
        addBtn.className = "dx-icon-btn"
        if (item.role === "toolbar" && existingCount > 0) {
          addBtn.textContent = "已添加"
          addBtn.disabled = true
        } else {
          addBtn.textContent = "添加"
          addBtn.addEventListener("click", async () => {
            if (!draftDoc) return
            const id = generateItemId(item.role === "toolbar" ? "tb" : "card", allActiveIds())
            if (item.role === "toolbar") {
              draftDoc[mode] = addToolbar(draftDoc[mode], item, id)
            } else {
              draftDoc[mode] = addCard(draftDoc[mode], item, id)
            }
            closeModals()
            await syncView(draftDoc[mode])
            notice.textContent = `已添加「${item.title || item.widget}」`
            const addedView = mountedCards.get(id)
            if (addedView) {
              addedView.frame.scrollIntoView({block: "nearest"})
              addedView.grip.focus({preventScroll: true})
            }
          })
        }

        row.append(info, addBtn)
        list.append(row)
      }
      groupEl.append(list)
      catalogBody.append(groupEl)
    }

    catalogModal.hidden = false
    catalogModal.querySelector<HTMLButtonElement>("[data-close-modal]")?.focus({preventScroll: true})
  }

  function renderConfigForm(kind: "card" | "toolbar", id: string) {
    if (!draftDoc) return
    const layout = draftDoc[mode]
    const entry = kind === "card"
      ? layout.cards.find(c => c.id === id)
      : layout.toolbars.find(t => t.id === id)
    if (!entry) {
      closeModals()
      return
    }
    const item = catalogMap.get(catalogKey(entry.instance, entry.widget))
    if (!item) {
      closeModals()
      return
    }

    configTitle.textContent = `配置 · ${item.title || item.widget}`
    configBody.replaceChildren()

    const merged = mergeConfig(item.config_schema, entry.config)
    const applyPatch = (patch: {title?: string, config?: Record<string, string>}) => {
      if (!draftDoc) return
      if (kind === "card") {
        draftDoc[mode] = updateCard(draftDoc[mode], id, patch)
      } else if (patch.config) {
        draftDoc[mode] = updateToolbar(draftDoc[mode], id, patch.config)
      }
      void syncView(draftDoc[mode])
    }

    if (kind === "card") {
      const cardEntry = entry as CardItem
      const fieldEl = document.createElement("label")
      fieldEl.className = "dx-field"
      const lbl = document.createElement("span")
      lbl.className = "dx-field-label"
      lbl.textContent = "自定义标题（可选）"
      const input = document.createElement("input")
      input.type = "text"
      input.className = "dx-input"
      input.name = "__card_title"
      input.maxLength = 64
      input.placeholder = item.title || item.widget
      input.value = cardEntry.title
      input.addEventListener("input", () => {
        applyPatch({title: sanitizeTitle(input.value)})
      })
      fieldEl.append(lbl, input)
      configBody.append(fieldEl)
    }

    const updateFieldValue = (field: ConfigField, nextVal: string) => {
      if (!draftDoc) return
      const cur = kind === "card"
        ? draftDoc[mode].cards.find(c => c.id === id)
        : draftDoc[mode].toolbars.find(t => t.id === id)
      if (!cur) return
      const nextCfg = sanitizeConfig(item.config_schema, {...cur.config, [field.key]: nextVal})
      applyPatch({config: nextCfg})
    }

    for (const field of item.config_schema) {
      const currentVal = merged[field.key] ?? field.default
      if (field.kind === "select") {
        const fieldEl = document.createElement("label")
        fieldEl.className = "dx-field"
        const lbl = document.createElement("span")
        lbl.className = "dx-field-label"
        lbl.textContent = field.label
        const select = document.createElement("select")
        select.className = "dx-select"
        select.name = field.key
        for (const opt of field.options) {
          const option = document.createElement("option")
          option.value = opt.value
          option.textContent = opt.label
          option.selected = opt.value === currentVal
          select.append(option)
        }
        select.addEventListener("change", () => updateFieldValue(field, select.value))
        fieldEl.append(lbl, select)
        configBody.append(fieldEl)
      } else if (field.kind === "toggle") {
        const row = document.createElement("label")
        row.className = "dx-toggle-row"
        const lbl = document.createElement("span")
        lbl.textContent = field.label
        const input = document.createElement("input")
        input.type = "checkbox"
        input.className = "dx-switch"
        input.name = field.key
        input.checked = currentVal === "true"
        input.addEventListener("change", () => updateFieldValue(field, input.checked ? "true" : "false"))
        row.append(lbl, input)
        configBody.append(row)
      } else {
        const fieldEl = document.createElement("label")
        fieldEl.className = "dx-field"
        const lbl = document.createElement("span")
        lbl.className = "dx-field-label"
        lbl.textContent = field.label
        const input = document.createElement("input")
        input.type = "text"
        input.className = "dx-input"
        input.name = field.key
        input.maxLength = 256
        input.value = currentVal
        input.addEventListener("input", () => updateFieldValue(field, input.value))
        fieldEl.append(lbl, input)
        configBody.append(fieldEl)
      }
    }
  }

  function openConfigModal(kind: "card" | "toolbar", id: string) {
    activeConfigTarget = {kind, id}
    renderConfigForm(kind, id)
    configModal.hidden = false
    const firstInput = configBody.querySelector<HTMLElement>("input, select")
    ;(firstInput ?? configDoneBtn).focus({preventScroll: true})
  }

  configResetBtn.addEventListener("click", () => {
    if (!draftDoc || !activeConfigTarget) return
    const {kind, id} = activeConfigTarget
    if (kind === "card") {
      draftDoc[mode] = updateCard(draftDoc[mode], id, {title: "", config: {}})
    } else {
      draftDoc[mode] = updateToolbar(draftDoc[mode], id, {})
    }
    void syncView(draftDoc[mode])
    renderConfigForm(kind, id)
  })

  configDoneBtn.addEventListener("click", () => closeModals())

  for (const modal of [catalogModal, configModal]) {
    modal.addEventListener("click", e => {
      if (e.target === modal || (e.target instanceof Element && e.target.closest("[data-close-modal]"))) {
        closeModals()
      }
    })
  }

  button("edit").onclick = () => {
    if (!busy) enterEditMode()
  }
  button("add-card").onclick = () => {
    if (draftDoc && !busy) openCatalogModal()
  }
  button("cancel").onclick = () => {
    if (draftDoc && !busy) exitEditMode()
  }
  button("reset").onclick = async () => {
    if (!draftDoc || busy) return
    abortDrag?.()
    closeModals()
    if (persistence === "server") {
      busy = true
      try {
        const resp = await fetch("/api/layout", {
          method: "DELETE",
          headers: {"X-Dextop": "1"},
        })
        const data = await resp.json().catch(() => ({}))
        if (!resp.ok) {
          notice.textContent = "恢复默认失败 · " + (data.error || "请求失败")
          return
        }
        const next = normalizeLayoutDoc(data, catalogMap, seedLayout)
        seedLayout = cloneLayoutDoc(next)
        committed = cloneLayoutDoc(next)
        draftDoc = cloneLayoutDoc(next)
        await syncView(draftDoc[mode])
        notice.textContent = "已恢复默认布局（服务端已同步）"
      } catch {
        notice.textContent = "恢复默认失败 · 请稍后重试"
      } finally {
        busy = false
      }
      return
    }

    if (undoDevice) {
      draftDoc[mode] = undoDevice
      undoDevice = undefined
    } else {
      undoDevice = cloneDeviceLayout(draftDoc[mode])
      draftDoc[mode] = cloneDeviceLayout(seedLayout[mode])
    }
    button("reset").textContent = undoDevice ? "撤销恢复" : "恢复默认"
    notice.textContent = hint()
    await syncView(draftDoc[mode])
  }

  button("save").onclick = () => {
    if (!draftDoc || busy) return
    abortDrag?.()
    closeModals()
    const nextDoc = cloneLayoutDoc(draftDoc)
    if (persistence === "browser") {
      try {
        localStorage.setItem(STORAGE_KEY, serializeLayout(nextDoc))
      } catch {
        notice.textContent = "未保存 · 请允许本设备存储后重试"
        return
      }
      exitEditMode(nextDoc)
      return
    }

    busy = true
    button("save").disabled = true
    void (async () => {
      try {
        const resp = await fetch("/api/layout", {
          method: "PUT",
          headers: {"Content-Type": "application/json", "X-Dextop": "1"},
          body: serializeLayout(nextDoc),
        })
        const data = await resp.json().catch(() => ({}))
        if (!resp.ok) {
          notice.textContent = "未保存 · " + (data.error || "请求失败")
          return
        }
        const savedDoc = normalizeLayoutDoc(data, catalogMap, nextDoc)
        exitEditMode(savedDoc)
      } catch {
        notice.textContent = "未保存 · 网络或服务端异常"
      } finally {
        busy = false
        button("save").disabled = false
      }
    })()
  }

  document.addEventListener("keydown", e => {
    if (e.key !== "Escape") return
    if (!catalogModal.hidden || !configModal.hidden) {
      e.preventDefault()
      closeModals()
      return
    }
    if (draftDoc && !busy) {
      e.preventDefault()
      exitEditMode()
    }
  })

  window.addEventListener("resize", () => abortDrag?.())
  mobile.onchange = () => {
    abortDrag?.()
    closeModals()
    mode = mobile.matches ? "mobile" : "desktop"
    undoDevice = undefined
    button("reset").textContent = "恢复默认"
    if (draftDoc) {
      notice.textContent = hint()
      void syncView(draftDoc[mode])
    } else {
      void syncView(committed[mode])
    }
  }

  function findDropTarget(dragId: string, x: number, y: number): string | null {
    if (!draftDoc) return null
    const pad = 7
    let ownRect: DOMRect | undefined
    let bestId: string | null = null
    let bestDist = Infinity
    for (const card of draftDoc[mode].cards) {
      const view = mountedCards.get(card.id)
      if (!view) continue
      const rect = view.frame.getBoundingClientRect()
      if (card.id === dragId) {
        ownRect = rect
        continue
      }
      if (x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad) {
        return card.id
      }
      const d = distToRect(x, y, rect)
      if (d < bestDist) {
        bestDist = d
        bestId = card.id
      }
    }
    if (ownRect && x >= ownRect.left && x <= ownRect.right && y >= ownRect.top && y <= ownRect.bottom) {
      return null
    }
    return bestId
  }

  function bindReorder(view: CardView) {
    const {frame, grip, allowedSpans} = view

    grip.onkeydown = e => {
      if (!draftDoc || abortDrag) return
      const layout = draftDoc[mode]
      const card = layout.cards.find(c => c.id === view.id)
      if (!card) return
      if (e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        if (mode === "mobile" || allowedSpans.length <= 1) return
        e.preventDefault()
        const next = stepSpan(card.span, allowedSpans, e.key === "ArrowRight" ? 1 : -1)
        draftDoc[mode] = setCardSpan(layout, view.id, next, allowedSpans)
        applyVisualOrderAndSpans(draftDoc[mode])
        announce(view)
        return
      }
      if (e.key === "[" || e.key === "-" || e.key === "]" || e.key === "+") {
        if (mode === "mobile" || allowedSpans.length <= 1) return
        e.preventDefault()
        const next = stepSpan(card.span, allowedSpans, e.key === "]" || e.key === "+" ? 1 : -1)
        draftDoc[mode] = setCardSpan(layout, view.id, next, allowedSpans)
        applyVisualOrderAndSpans(draftDoc[mode])
        announce(view)
        return
      }
      if (e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "ArrowDown" || e.key === "ArrowRight") {
        e.preventDefault()
        const delta = e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 1
        draftDoc[mode] = moveCardBy(layout, view.id, delta)
        applyVisualOrderAndSpans(draftDoc[mode])
        grip.focus({preventScroll: true})
        frame.scrollIntoView({block: "nearest"})
        announce(view)
      }
    }

    // Prevent Chromium from turning a quick touch drag into a fling that swallows the next tap on #save.
    frame.addEventListener("touchmove", event => {
      if (!draftDoc) return
      if (event.target instanceof Element && event.target.closest(".dx-size-btn, .dx-pill-action, .dx-edge-handle")) return
      if (event.cancelable) event.preventDefault()
    }, {passive: false})

    frame.addEventListener("pointerdown", e => {
      if (!draftDoc || abortDrag || !e.isPrimary || e.button !== 0) return
      if (e.target instanceof Element && e.target.closest(".dx-size-btn, .dx-edge-handle, .dx-pill-action")) return

      let moved = false
      let targetId: string | null = null
      let pointer = e
      let raf = 0

      try {
        frame.setPointerCapture(e.pointerId)
      } catch {
        // Ignore if pointer capture is unavailable.
      }

      const clearOver = () => {
        for (const v of mountedCards.values()) v.frame.classList.remove("drag-over")
      }

      const updateTarget = () => {
        const next = findDropTarget(view.id, pointer.clientX, pointer.clientY)
        if (next === targetId) return
        clearOver()
        targetId = next
        if (targetId) {
          const targetView = mountedCards.get(targetId)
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
        if (!cancel && moved && draftDoc && targetId && targetId !== view.id) {
          draftDoc[mode] = moveCard(draftDoc[mode], view.id, targetId)
          applyVisualOrderAndSpans(draftDoc[mode])
          announce(view)
        } else if (draftDoc) {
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

  function bindEdgeResize(view: CardView) {
    const {edge, allowedSpans} = view
    if (allowedSpans.length <= 1) return

    edge.addEventListener("touchmove", event => {
      if (draftDoc && event.cancelable) event.preventDefault()
    }, {passive: false})

    edge.addEventListener("pointerdown", e => {
      if (!draftDoc || abortDrag || mode === "mobile" || !e.isPrimary || e.button !== 0) return
      const card = draftDoc[mode].cards.find(c => c.id === view.id)
      if (!card) return
      e.preventDefault()
      e.stopPropagation()

      const startX = e.clientX
      const startSpan: Span = card.span
      const gap = parseFloat(getComputedStyle(grid).columnGap) || 14
      const colW = (grid.clientWidth + gap) / 12
      edge.classList.add("resizing")
      try {
        edge.setPointerCapture(e.pointerId)
      } catch {
        // Ignore capture failure.
      }

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId || !draftDoc) return
        const deltaCols = Math.round((ev.clientX - startX) / colW)
        const best = snapSpan(startSpan + deltaCols, allowedSpans)
        const curCard = draftDoc[mode].cards.find(c => c.id === view.id)
        if (curCard && best !== curCard.span) {
          draftDoc[mode] = setCardSpan(draftDoc[mode], view.id, best, allowedSpans)
          applyVisualOrderAndSpans(draftDoc[mode])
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
        if (cancel && draftDoc) {
          draftDoc[mode] = setCardSpan(draftDoc[mode], view.id, startSpan, allowedSpans)
          applyVisualOrderAndSpans(draftDoc[mode])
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
    async start() {
      await syncView(committed[mode])
      button("edit").disabled = catalog.length === 0
    },
  }
}
