// Owns the reader's viewport snapshots, animation clock and cleanup.
import type { Context } from "@opencode/plugin/tui/context"
import { OptimizedBuffer } from "@opentui/core"
import { createSignal, getOwner, onCleanup, untrack } from "solid-js"
import {
  Palette,
  random,
  type Cell,
  type Entering,
  type Leaving,
  type LoadingAnimation,
  type TransitionAnimation,
} from "./kit"

type Region = { x: number; y: number; width: number; height: number; scrollTop?: number }
type Bounds = Region & { key: string; screen: string }
type Snapshot = {
  rect: Bounds
  buffer: OptimizedBuffer
  cells: Cell[]
  rows: { left: number; right: number }[]
  readable: Cell[]
}
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })
const spread = 480

export function createBodyMotion(
  context: Pick<Context, "renderer" | "theme">,
  region: () => Region | undefined,
  enabled: () => boolean,
  transition: () => TransitionAnimation,
  loading: LoadingAnimation,
) {
  const renderer = context.renderer
  const [phase, setPhase] = createSignal<"idle" | "waiting" | "reveal">("idle")
  const [frame, setFrame] = createSignal(0)
  const palette = new Palette()
  const widths = new Map<string, number>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let epoch = 0
  let disposed = false
  let started = 0
  let delay = 0
  let old: Snapshot | undefined
  let pending: (() => void) | undefined
  let revealFrame: ReturnType<typeof prepare> | undefined

  function snapshot(buffer: OptimizedBuffer, rect: Bounds) {
    const cells: Cell[] = []
    const rows: Snapshot["rows"] = []
    const lines = buffer.getSpanLines()
    const background = context.theme.surface("dialog").background.base
    // @note Borrowed Session cells and their native grapheme IDs cannot outlive the callback.
    for (let y = 0; y < rect.height; y++) {
      let x = 0
      const row = { left: Infinity, right: 0 }
      for (const span of lines[rect.y + y]?.spans ?? []) {
        const end = x + span.width
        if (end > rect.x && x < rect.x + rect.width) {
          const bg = span.bg.a === 0 ? background : span.bg
          for (const { segment: glyph } of segmenter.segment(span.text)) {
            const width = glyphWidth(buffer, glyph)
            const left = x - rect.x
            if (width && left >= 0 && left + width <= rect.width) {
              cells.push({ x: left, y, width, glyph, fg: span.fg, bg, attributes: span.attributes })
              row.left = Math.min(row.left, left)
              row.right = left + width
            }
            x += width
          }
        }
        x = end
      }
      rows.push(row)
    }
    return { cells, rows }
  }

  function glyphWidth(buffer: OptimizedBuffer, glyph: string) {
    if (/^[ -~]$/.test(glyph)) return 1
    const known = widths.get(glyph)
    if (known !== undefined) return known
    const encoded = buffer.encodeUnicode(glyph)
    const width = encoded.data.reduce((sum, part) => sum + part.width, 0)
    buffer.freeUnicode(encoded)
    if (widths.size < 4096) widths.set(glyph, width)
    return width
  }

  function frozen(buffer: OptimizedBuffer, rect: Bounds): Snapshot {
    const captured = snapshot(buffer, rect)
    const owned = OptimizedBuffer.create(rect.width, rect.height, buffer.widthMethod, {
      owner: renderer.nativeScene,
      respectAlpha: false,
    })
    try {
      for (const cell of captured.cells) owned.drawText(cell.glyph, cell.x, cell.y, cell.fg, cell.bg, cell.attributes)
      return {
        ...captured,
        rect,
        buffer: owned,
        readable: captured.cells.filter((cell) => /[\p{L}\p{N}]/u.test(cell.glyph)),
      }
    } catch (error) {
      owned.destroy()
      throw error
    }
  }

  function paintFrozen(buffer: OptimizedBuffer, previous: Snapshot, rect: Bounds) {
    for (let y = 0; y < Math.min(rect.height, previous.rows.length); y++) {
      const { left, right } = previous.rows[y]!
      if (right > left) buffer.drawFrameBuffer(rect.x + left, rect.y + y, previous.buffer, left, y, right - left, 1)
    }
  }

  function prepare(previous: Cell[], next: Cell[], rect: Bounds, now: number) {
    if (previous.length === next.length && previous.every((cell, i) => sameGlyph(cell, next[i]!))) return
    const animation = untrack(transition)
    const index = (cell: Cell) => cell.y * rect.width + cell.x
    const before = new Map(previous.map((cell) => [index(cell), cell]))
    const seed = (Math.random() * 0x7fffffff) | 0
    const times = new Map<number, number | null>()
    const entering: Entering[] = []
    const leaving: Leaving[] = []
    let end = 0
    for (const cell of next) {
      const id = index(cell)
      const prior = before.get(id)
      const stable = prior && sameGlyph(prior, cell) && prior.attributes === cell.attributes && prior.fg.equals(cell.fg)
      const start = stable
        ? null
        : Math.round(spread * (0.8 * random(id, seed, 1) ** 1.3 + 0.2 * (cell.y / rect.height)))
      for (let offset = 0; offset < cell.width; offset++) times.set(id + offset, start)
      if (start === null) continue
      const duration = Math.max(0, animation.duration(cell, random(id, seed, 2)))
      entering.push({ cell, start, duration, seed: id })
      end = Math.max(end, start + duration)
    }
    for (const cell of previous) {
      if (cell.y >= rect.height) continue
      const id = index(cell)
      let exit = Infinity
      for (let offset = 0; offset < cell.width; offset++) exit = Math.min(exit, times.get(id + offset) ?? Infinity)
      if (exit === Infinity) {
        if (times.has(id)) continue
        exit = Math.round(random(id, seed, 3) ** 1.3 * spread)
      }
      leaving.push({ cell, exit, seed: id })
      end = Math.max(end, exit)
    }
    return { animation, entering, leaving, seed, end, key: rect.key, at: now }
  }

  function afterPaint(run: () => void) {
    const current = epoch
    queueMicrotask(() => {
      if (current === epoch && !disposed) run()
    })
  }

  function postProcess(buffer: OptimizedBuffer) {
    untrack(() => {
      if (!enabled()) return afterPaint(settle)
      const now = performance.now()
      const rect = bounds(buffer, region())
      const selection = renderer.getSelection()
      if (!rect || (selection?.isActive && (selection.isDragging || selection.selectedRenderables.length))) {
        if (phase() === "reveal" || pending) return afterPaint(settle)
        old?.buffer.destroy()
        old = undefined
        palette.clear()
        return
      }
      try {
        if (phase() === "waiting") {
          // @note Markdown may still be laying out the previous release in the first native frame.
          if (!old && delay-- > 0) return afterPaint(() => renderer.requestRender())
          if (old?.rect.key !== rect.key || !old.readable.length) {
            const next = frozen(buffer, rect)
            old?.buffer.destroy()
            old = next
            palette.clear()
          }
          paintFrozen(buffer, old, rect)
          if (pending) return afterPaint(applyPending)
          loading.paint({ ...paintContext(buffer, rect), cells: old.readable, elapsed: now - started })
          return
        }
        if (!old || rect.screen !== old.rect.screen || rect.width !== old.rect.width || now - started >= 1600)
          return afterPaint(cancel)
        if (delay > 0) {
          afterPaint(() => renderer.requestRender())
          if (--delay === 0) {
            revealFrame = prepare(old.cells, snapshot(buffer, rect).cells, rect, now)
            if (!revealFrame) return afterPaint(cancel)
          }
          paintFrozen(buffer, old, rect)
          return
        }
        if (!revealFrame || revealFrame.key !== rect.key || now - revealFrame.at >= revealFrame.end)
          return afterPaint(cancel)
        const { animation, entering, leaving, seed, at } = revealFrame
        const elapsed = now - at
        const paint = { ...paintContext(buffer, rect), seed }
        for (const { cell, start } of entering) {
          if (elapsed >= start) continue
          for (let x = 0; x < cell.width; x++)
            buffer.drawText(" ", rect.x + cell.x + x, rect.y + cell.y, cell.bg, cell.bg, 0)
        }
        for (const item of leaving) if (elapsed < item.exit) animation.leave(paint, item, elapsed)
        for (const item of entering) {
          const time = elapsed - item.start
          if (time >= 0 && time < item.duration) animation.enter(paint, item, time)
        }
      } catch {
        afterPaint(settle)
      }
    })
  }

  function paintContext(buffer: OptimizedBuffer, rect: Bounds) {
    const text = context.theme.surface("dialog").text
    return {
      colors: { text: text.base, alert: text.feedback?.error?.base, accent: text.action.primary.base },
      palette,
      canvas: {
        draw: (cell: Cell, glyph: string, fg = cell.fg, bg = cell.bg, attributes = cell.attributes) =>
          buffer.drawText(glyph, rect.x + cell.x, rect.y + cell.y, fg, bg, attributes),
      },
    }
  }

  function tick() {
    if (untrack(phase) === "idle") return
    timer = setTimeout(
      () => {
        if (renderer.isDestroyed) return cancel()
        if (!untrack(enabled)) return settle()
        setFrame((value) => value + 1)
        renderer.requestRender()
        tick()
      },
      untrack(phase) === "waiting" ? loading.tickMs : 40,
    )
  }

  function cancel() {
    epoch++
    pending = undefined
    clearTimeout(timer)
    if (untrack(phase) !== "idle") renderer.removePostProcessFn(postProcess)
    old?.buffer.destroy()
    old = undefined
    revealFrame = undefined
    palette.clear()
    setPhase("idle")
    if (!renderer.isDestroyed) renderer.requestRender()
  }
  function settle() {
    const ready = pending
    cancel()
    ready?.()
  }
  function applyPending() {
    if (!pending) return
    if (!untrack(enabled)) return settle()
    const current = epoch
    const update = pending
    pending = undefined
    update()
    if (current !== epoch || disposed) return
    started = performance.now()
    delay = 2
    setPhase("reveal")
    renderer.requestRender()
  }
  function wait() {
    if (disposed || untrack(phase) === "waiting") return
    cancel()
    if (!untrack(enabled) || renderer.isDestroyed) return
    started = performance.now()
    delay = 2
    setFrame(0)
    setPhase("waiting")
    renderer.addPostProcessFn(postProcess)
    renderer.requestRender()
    tick()
  }
  function reveal(update = () => {}) {
    if (disposed) return
    pending = update
    if (untrack(phase) !== "waiting" || !untrack(enabled)) return settle()
    if (old) applyPending()
    else renderer.requestRender()
  }
  function dispose() {
    if (disposed) return
    disposed = true
    cancel()
    renderer.off("destroy", dispose)
  }
  renderer.on("destroy", dispose)
  if (getOwner()) onCleanup(dispose)
  return { wait, reveal, cancel, dispose, phase, frame }
}

function sameGlyph(a: Cell, b: Cell) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.glyph === b.glyph
}

function bounds(buffer: OptimizedBuffer, rect?: Region): Bounds | undefined {
  if (!rect || ![rect.x, rect.y, rect.width, rect.height, rect.scrollTop ?? 0].every(Number.isFinite)) return
  const x = Math.max(0, Math.ceil(rect.x))
  const y = Math.max(0, Math.ceil(rect.y))
  const width = Math.min(buffer.width, Math.floor(rect.x + rect.width)) - x
  const height = Math.min(buffer.height, Math.floor(rect.y + rect.height)) - y
  const screen = `${buffer.width}:${buffer.height}`
  if (width > 0 && height > 0)
    return { x, y, width, height, screen, key: `${screen}:${x}:${y}:${width}:${height}:${rect.scrollTop ?? 0}` }
}
