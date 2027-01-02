// Unread exercise notifications inside a VM console. Does nothing for other VMs.
;(() => {
  const vmId = new URLSearchParams(location.search).get("vmId")
  if (!vmId) return
  const baseTitle = document.title
  let exerciseId = null
  let unread = []
  let open = false
  let seen = ""
  let timer = null

  const style = document.createElement("style")
  style.textContent = `
    #ex-inbox { position: fixed; top: 10px; right: 12px; z-index: 300; font: 13px system-ui, sans-serif; color: #e4e4e7; max-width: min(380px, calc(100vw - 24px)); }
    #ex-inbox button { font: inherit; cursor: pointer; border-radius: 6px; border: 1px solid #52525b; background: #27272a; color: #e4e4e7; padding: 4px 10px; }
    #ex-inbox .ex-toggle { float: right; background: #b45309; border-color: #f59e0b; color: #fff; font-weight: 600; box-shadow: 0 2px 8px rgba(0,0,0,.6); }
    #ex-inbox .ex-list { clear: both; margin-top: 40px; max-height: 70vh; overflow: auto; background: rgba(9,9,11,.96); border: 1px solid #3f3f46; border-radius: 8px; padding: 4px 12px; }
    #ex-inbox .ex-item { padding: 10px 0; border-bottom: 1px solid #27272a; }
    #ex-inbox .ex-item:last-child { border-bottom: 0; }
    #ex-inbox p { margin: 4px 0 8px; white-space: pre-wrap; overflow-wrap: anywhere; color: #d4d4d8; }
    #ex-inbox a { color: #c4b5fd; display: block; padding: 8px 0; }`
  const root = document.createElement("div")
  root.id = "ex-inbox"
  root.hidden = true
  for (const type of ["keydown", "keyup", "keypress"]) root.addEventListener(type, (e) => e.stopPropagation())

  const el = (tag, props = {}, ...kids) => {
    const node = Object.assign(document.createElement(tag), props)
    node.append(...kids)
    return node
  }

  async function markRead(id, button) {
    button.disabled = true
    const res = await fetch(`/api/exercise/${encodeURIComponent(exerciseId)}/injects`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ injectId: id, action: "acknowledge" }),
    }).catch(() => null)
    if (res && res.ok) {
      unread = unread.filter((n) => n.id !== id)
      render()
    } else {
      button.disabled = false
      button.textContent = "Try again"
    }
  }

  function render() {
    document.title = unread.length ? `(${unread.length}) ${baseTitle}` : baseTitle
    root.hidden = unread.length === 0
    root.replaceChildren()
    if (!unread.length) {
      open = false
      return
    }
    const toggle = el("button", { className: "ex-toggle", textContent: `${unread.length} unread`, onclick: () => { open = !open; render() } })
    toggle.setAttribute("aria-expanded", String(open))
    root.append(toggle)
    if (!open) return
    const list = el("div", { className: "ex-list" })
    for (const n of unread) {
      const read = el("button", { textContent: "Mark as read" })
      read.onclick = () => markRead(n.id, read)
      list.append(el("div", { className: "ex-item" }, el("strong", { textContent: n.title }), el("p", { textContent: n.body }), read))
    }
    list.append(el("a", { href: `/exercise?exerciseId=${encodeURIComponent(exerciseId)}&tab=injects`, target: "_blank", rel: "noreferrer", textContent: "Open all notifications" }))
    root.append(list)
  }

  async function poll() {
    clearTimeout(timer)
    try {
      const res = await fetch(`/api/exercise/inbox?vmId=${encodeURIComponent(vmId)}`, { cache: "no-store" })
      if (res.ok) {
        const data = await res.json()
        if (!data.exerciseId) return
        if (!exerciseId) {
          document.head.append(style)
          document.body.append(root)
        }
        exerciseId = data.exerciseId
        unread = data.unread
        const key = unread.map((n) => n.id).join()
        if (key !== seen) render()
        seen = key
      } else if (!exerciseId) return
    } catch {
      if (!exerciseId) return
    }
    timer = setTimeout(poll, document.hidden ? 30000 : 10000)
  }
  document.addEventListener("visibilitychange", () => { if (exerciseId && !document.hidden) poll() })
  poll()
})()
