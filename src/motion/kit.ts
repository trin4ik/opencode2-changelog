// Contracts and shared glyph/color helpers for reader animations.
import { RGBA } from "@opentui/core"

export type Cell = { x: number; y: number; width: number; glyph: string; fg: RGBA; bg: RGBA; attributes: number }

export type Canvas = {
  draw(cell: Cell, glyph: string, fg?: RGBA, bg?: RGBA, attributes?: number): void
}

type MotionColors = { accent: RGBA; alert?: RGBA; text: RGBA }

export type LoadingFrame = {
  canvas: Canvas
  cells: readonly Cell[]
  elapsed: number
  colors: MotionColors
  palette: Palette
}

export type LoadingAnimation = {
  tickMs: number
  paint(frame: LoadingFrame): void
}

export type Entering = { cell: Cell; start: number; duration: number; seed: number }
export type Leaving = { cell: Cell; exit: number; seed: number }
export type TransitionFrame = { canvas: Canvas; colors: MotionColors; palette: Palette; seed: number }

export type TransitionAnimation = {
  id: string
  title: string
  /** Entry length of a changed cell, from a uniform `random` in [0, 1); 0 shows it as is. */
  duration(cell: Cell, random: number): number
  /** Called while `0 <= local < item.duration`. */
  enter(frame: TransitionFrame, item: Entering, local: number): void
  /** Called while `elapsed < item.exit`. */
  leave(frame: TransitionFrame, item: Leaving, elapsed: number): void
}

export function hash(a: number, b = 0, c = 0): number {
  let h =
    Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^
    Math.imul(b + 0x7f4a7c15, 0xc2b2ae35) ^
    Math.imul(c + 0x165667b1, 0x27d4eb2f)
  h ^= h >>> 15
  h = Math.imul(h, 0x2c1b3c6d)
  h ^= h >>> 12
  return h >>> 0
}

export const random = (a: number, b = 0, c = 0) => hash(a, b, c) / 0x1_0000_0000

const LATIN = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#?$&"
const CYRILLIC = "абвгдеёжзийклмнопрстуфхцчшщъыьэюяіїєґ"
/** Same-case alphabet of a single-cell letter/digit; complex and wide graphemes are left intact. */
export function alphabetFor(glyph: string): string | undefined {
  const lower = glyph.toLowerCase()
  if (/^[a-z0-9#?$&]$/.test(lower)) return glyph === lower && /[a-z]/.test(lower) ? LATIN.toLowerCase() : LATIN
  if (lower.length === 1 && CYRILLIC.includes(lower)) return glyph === lower ? CYRILLIC : CYRILLIC.toUpperCase()
  return
}

export function randomGlyph(alphabet: string, a: number, b = 0, c = 0): string {
  return alphabet[hash(a, b, c) % alphabet.length]!
}

export function intermediates(glyph: string): string[] | undefined {
  const alphabet = alphabetFor(glyph)
  if (!alphabet) return
  const index = Math.max(0, alphabet.indexOf(glyph))
  return [7, 14, 21].map((step) => alphabet[(index + step) % alphabet.length]!)
}

const LOOKALIKES: Record<string, string> = {
  a: "4", b: "8", e: "3", g: "6", i: "1", l: "1", o: "0", s: "5", t: "7", z: "2",
  а: "4", б: "6", в: "8", е: "3", з: "3", о: "0", т: "7", ч: "4", э: "3", ь: "b",
} // prettier-ignore

export function lookalike(glyph: string): string | undefined {
  return LOOKALIKES[glyph.toLowerCase()]
}

export function leaveDimmed(frame: TransitionFrame, item: Leaving, elapsed: number) {
  const level = Math.min(4, Math.floor(elapsed / 40))
  frame.canvas.draw(item.cell, item.cell.glyph, frame.palette.fade(item.cell.fg, item.cell.bg)[level])
}

/** Eight steps from a colour (0) toward a background (7, 85% blended); cached per colour pair. */
export class Palette {
  private cache = new Map<string, RGBA[]>()

  fade(fg: RGBA, bg: RGBA): RGBA[] {
    const key = `${fg.toInts()}:${bg.toInts()}`
    const saved = this.cache.get(key)
    if (saved) return saved
    const colors = Array.from({ length: 8 }, (_, level) => {
      const blend = (level / 7) * 0.85
      const mix = (from: number, to: number) => from * (1 - blend) + to * blend
      return RGBA.fromValues(mix(fg.r, bg.r), mix(fg.g, bg.g), mix(fg.b, bg.b), fg.a)
    })
    this.cache.set(key, colors)
    return colors
  }

  clear() {
    this.cache.clear()
  }
}
