/** Loads and parses the upstream OpenCode V2 release notes for the changelog panel. */
import { createHash } from "node:crypto"

export type Release = {
  version: string
  date: string
  markdown: string
  url: string
  hash: string
  prs: number[]
}

export type ReleaseItem = {
  id: string
  markdown: string
  sectionPath: string[]
  highlight: boolean
  mandatory: boolean
}

export type ExtraRelease = { version: string; date: string; markdown: string; url: string }

const REPOSITORY = "anomalyco/opencode"
export const SOURCE_URL = `https://raw.githubusercontent.com/${REPOSITORY}/dev/CHANGELOG.md`
const TAGS_URL = `https://api.github.com/repos/${REPOSITORY}/git/matching-refs/tags/v2.`
// The endpoint OpenCode's own updater (`/update`, install script) reads; npm is its distribution channel.
const UPDATER_URL = "https://opencode.ai/update/api/latest/cli/npm"
const NPM_LATEST_URL = "https://registry.npmjs.org/@opencode%2Fcli/latest"
const tagChangelogUrl = (version: string) => `https://raw.githubusercontent.com/${REPOSITORY}/v${version}/CHANGELOG.md`
const releaseApiUrl = (version: string) => `https://api.github.com/repos/${REPOSITORY}/releases/tags/v${version}`
export const SOURCE_PAGE_PREFIX = `https://github.com/${REPOSITORY}/`

const MAX_SOURCE_BYTES = 2 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 20_000
const EXTRA_TIMEOUT_MS = 10_000
const RELEASE_HEADING = /^##\s+v?(\d+\.\d+\.\d+)\s+[—–-]\s+(\d{4}-\d{2}-\d{2})\s*$/gm
const PR_URL = /\]\(https:\/\/github\.com\/anomalyco\/opencode\/pull\/(\d+)\)/g
export const V2_VERSION = /^2\.\d+\.\d+$/

export function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number)
  const b = right.split(".").map(Number)
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return (a[index] ?? 0) - (b[index] ?? 0)
  return 0
}

function createRelease(version: string, date: string, markdown: string, url: string): Release {
  const section = markdown.replace(/\r\n?/g, "\n").trim()
  return {
    version,
    date,
    markdown: section,
    url,
    hash: createHash("sha256").update(section).digest("hex"),
    prs: [...new Set([...section.matchAll(PR_URL)].map((match) => Number(match[1])))],
  }
}

const newestFirst = (left: Release, right: Release) => compareVersions(right.version, left.version)

export function parseChangelog(markdown: string, ref = "dev"): Release[] {
  if (!markdown.trim() || !/^#\s+Changelog\s*$/m.test(markdown)) {
    throw new Error("Invalid changelog source: missing Changelog heading")
  }

  const headings = [...markdown.matchAll(RELEASE_HEADING)]
  const releases = new Map<string, Release>()

  for (let index = 0; index < headings.length; index++) {
    const heading = headings[index]
    const version = heading[1]
    const date = heading[2]
    if (!version.startsWith("2.") || releases.has(version)) continue

    const start = heading.index! + heading[0].length
    const end = headings[index + 1]?.index ?? markdown.length
    const section = markdown.slice(start, end).trim()
    if (!section) continue

    const anchor = `v${version.replaceAll(".", "")}--${date}`
    releases.set(
      version,
      createRelease(version, date, section, `https://github.com/${REPOSITORY}/blob/${ref}/CHANGELOG.md#${anchor}`),
    )
  }

  if (releases.size === 0) throw new Error("Invalid changelog source: no V2 releases found")
  return [...releases.values()].sort(newestFirst)
}

export function buildReleases(source: { markdown: string; extra: ExtraRelease[] }): Release[] {
  const releases = new Map(parseChangelog(source.markdown).map((release) => [release.version, release]))
  for (const extra of source.extra) {
    if (!releases.has(extra.version))
      releases.set(extra.version, createRelease(extra.version, extra.date, extra.markdown, extra.url))
  }
  return [...releases.values()].sort(newestFirst)
}

export function releaseItems(release: Release): ReleaseItem[] {
  const lines = release.markdown.replace(/\r\n?/g, "\n").split("\n")
  const items: ReleaseItem[] = []
  const counts = new Map<string, number>()
  let path: string[] = []
  let block: string[] = []
  let fence: { char: string; length: number } | undefined
  let listIndent: number | undefined

  const save = () => {
    const markdown = block.join("\n").trim()
    block = []
    listIndent = undefined
    if (!markdown) return
    const explicitRisk =
      /\b(?:CVE-\d{4}-\d{4,}|\bsecurity\b|\bvulnerabilit\w*\b|\bexploit\w*\b|\bcritical\s+(?:bug|issue|fix)\b)/i.test(
        markdown,
      )
    const sectionRisk = path.some((part) => /^(?:breaking changes|security(?:\b|$))/i.test(part))
    const content = `${JSON.stringify(path)}\n${markdown}`
    const ordinal = counts.get(content) ?? 0
    counts.set(content, ordinal + 1)
    items.push({
      id: createHash("sha256").update(`${content}\n${ordinal}`).digest("hex").slice(0, 16),
      markdown,
      sectionPath: path,
      highlight: /^highlights$/i.test(path[0] ?? ""),
      mandatory: sectionRisk || explicitRisk,
    })
  }

  for (const line of lines) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence || marker) {
      block.push(line)
      if (marker) {
        if (!fence) fence = { char: marker[0], length: marker.length }
        else if (marker[0] === fence.char && marker.length >= fence.length && line.trim() === marker) fence = undefined
      }
      continue
    }

    const heading = /^(#{2,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      save()
      // GitHub bodies can start at ## or skip parents: promote orphan headings without losing their text.
      const depth = Math.min(Math.max(0, heading[1].length - 3), path.length)
      path = [...path.slice(0, depth), heading[2]]
      continue
    }

    if (!line.trim()) {
      // Blank lines separate prose/table blocks, but are retained within a list item.
      if (block.length && listIndent !== undefined) block.push(line)
      else save()
      continue
    }

    const bullet = /^(\s*)(?:[-+*]|\d+[.)])\s/.exec(line)
    if (bullet && (listIndent === undefined || bullet[1].length <= listIndent)) {
      if (block.length) save()
      listIndent = bullet[1].length
    } else if (listIndent !== undefined && !/^\s/.test(line) && block.at(-1)?.trim() === "") {
      save()
    }
    block.push(line)
  }
  if (fence) throw new Error(`Cannot build personal selection for ${release.version}: unclosed fenced code block`)
  save()
  return items
}

export function renderItems(items: ReleaseItem[], ids: readonly string[]): string {
  const requested = new Set(ids)
  const output: string[] = []
  let previous: string[] = []
  for (const item of items) {
    if (!requested.delete(item.id)) continue
    let common = 0
    while (common < previous.length && previous[common] === item.sectionPath[common]) common++
    for (let index = common; index < item.sectionPath.length; index++) {
      output.push(`${"#".repeat(index + 3)} ${item.sectionPath[index]}`)
    }
    output.push(item.markdown)
    previous = item.sectionPath
  }
  if (requested.size) throw new Error(`Unknown release item ID: ${requested.values().next().value}`)
  return output.join("\n\n")
}

export function mainItems(items: ReleaseItem[]): ReleaseItem[] {
  return items.filter((item) => item.highlight || item.mandatory)
}

/** @note The Highlights heading names the view, not content to translate. */
export function mainNotes(items: ReleaseItem[]): string {
  const ids = mainItems(items).map((item) => item.id)
  return renderItems(items, ids).replace(/^###\s+Highlights[ \t]*\n+/i, "")
}

const LIST_ITEM = /^\s*(?:[-+*]|\d+[.)])\s/
// @note Sentences and PR references are content, not model-added lead-ins.
const LEAD_IN = /^(?:#{1,6}\s+\S.*|\*\*[^*]+\*\*:?|[^.!?]{0,59}[^.!?)\s])\s*$/

export function withoutLeadIn(text: string, source: string): string {
  if (!LIST_ITEM.test(source)) return text
  const lines = text.replace(/^(?:[ \t]*\n)+/, "").split("\n")
  const first = lines.findIndex((line) => LIST_ITEM.test(line))
  if (first < 1 || first > 2 || !LEAD_IN.test(lines[0]!) || (first === 2 && lines[1]!.trim())) return text
  return lines.slice(first).join("\n")
}

export function candidateItems(items: ReleaseItem[]): ReleaseItem[] {
  const mainMarkdown = new Set(mainItems(items).map((item) => item.markdown))
  return items.filter((item) => !item.highlight && !item.mandatory && !mainMarkdown.has(item.markdown))
}

async function fetchText(url: string, signal: AbortSignal, accept?: string): Promise<string> {
  const response = await fetch(url, { signal, headers: accept ? { accept } : undefined })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Changelog request failed: HTTP ${response.status} ${response.statusText} (${url})`)
  }
  const declaredLength = Number(response.headers.get("content-length"))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_SOURCE_BYTES) {
    await response.body?.cancel().catch(() => {})
    throw new Error("Changelog source exceeds the 2 MiB limit")
  }
  if (!response.body) throw new Error("Changelog response has no body")

  const chunks: Uint8Array[] = []
  let size = 0
  for await (const value of response.body) {
    size += value.byteLength
    if (size > MAX_SOURCE_BYTES) throw new Error("Changelog source exceeds the 2 MiB limit")
    chunks.push(value)
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))
  } catch {
    throw new Error("Invalid changelog source: response is not valid UTF-8")
  }
}

async function fetchJson(url: string, signal: AbortSignal): Promise<unknown> {
  return JSON.parse(
    await fetchText(
      url,
      signal,
      url.startsWith("https://api.github.com/") ? "application/vnd.github+json" : "application/json",
    ),
  )
}

async function versionField(url: string, signal: AbortSignal): Promise<string | undefined> {
  const version = ((await fetchJson(url, signal)) as { version?: unknown } | null)?.version
  return typeof version === "string" && V2_VERSION.test(version) ? version : undefined
}

async function latestTag(signal: AbortSignal): Promise<string | undefined> {
  const refs = await fetchJson(TAGS_URL, signal)
  if (!Array.isArray(refs)) throw new Error("Unexpected GitHub tags response")
  return refs
    .flatMap((item) => {
      const match = /^refs\/tags\/v(\d+\.\d+\.\d+)$/.exec((item as { ref?: unknown })?.ref as string)
      return match && V2_VERSION.test(match[1]) ? [match[1]] : []
    })
    .sort((left, right) => compareVersions(right, left))[0]
}

async function releaseNotes(version: string, signal: AbortSignal): Promise<ExtraRelease | undefined> {
  const value = (await fetchJson(releaseApiUrl(version), signal)) as Record<string, unknown> | null
  if (
    !value ||
    value.tag_name !== `v${version}` ||
    value.draft !== false ||
    value.prerelease !== false ||
    typeof value.body !== "string" ||
    !value.body.trim() ||
    typeof value.published_at !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T/.test(value.published_at) ||
    typeof value.html_url !== "string" ||
    !value.html_url.startsWith(SOURCE_PAGE_PREFIX)
  )
    return
  return { version, date: value.published_at.slice(0, 10), markdown: value.body, url: value.html_url }
}

export async function lookupLatest(signal?: AbortSignal) {
  for (const lookup of [
    (signal: AbortSignal) => versionField(UPDATER_URL, signal),
    (signal: AbortSignal) => versionField(NPM_LATEST_URL, signal),
    latestTag,
  ]) {
    signal?.throwIfAborted()
    const latest = await lookup(within(EXTRA_TIMEOUT_MS, signal)).catch(() => undefined)
    signal?.throwIfAborted()
    if (latest) return latest
  }
}

/** @note Dev and tag changelogs can lag publishing, so missing notes also fall back to the Release body. */
export async function loadChangelog(
  signal?: AbortSignal,
  wanted: readonly (string | undefined)[] = [],
  knownLatest?: string | null,
) {
  signal?.throwIfAborted()
  const optional = async <T>(run: () => Promise<T>): Promise<T | undefined> => {
    const value = await run().catch(() => undefined)
    signal?.throwIfAborted()
    return value
  }

  let markdown: string
  try {
    markdown = await fetchText(SOURCE_URL, within(REQUEST_TIMEOUT_MS, signal))
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof DOMException && error.name === "TimeoutError")
      throw new Error("Changelog request timed out after 20 seconds")
    throw error
  }
  const releases = new Map(parseChangelog(markdown).map((release) => [release.version, release]))
  const latest = knownLatest === undefined ? await lookupLatest(signal) : (knownLatest ?? undefined)
  const extra: ExtraRelease[] = []
  // @note One tag's changelog usually covers older missing versions too.
  const checked = [...new Set([latest, ...wanted])]
    .filter((version): version is string => !!version && V2_VERSION.test(version))
    .sort((left, right) => compareVersions(right, left))
  for (const version of checked) {
    if (releases.has(version)) continue
    const tagged = await optional(async () =>
      parseChangelog(await fetchText(tagChangelogUrl(version), within(EXTRA_TIMEOUT_MS, signal)), `v${version}`),
    )
    for (const item of tagged ?? []) {
      if (releases.has(item.version) || compareVersions(item.version, version) > 0) continue
      releases.set(item.version, item)
      extra.push({ version: item.version, date: item.date, markdown: item.markdown, url: item.url })
    }
    if (releases.has(version)) continue
    const item = await optional(() => releaseNotes(version, within(EXTRA_TIMEOUT_MS, signal)))
    if (!item) continue
    extra.push(item)
    releases.set(version, createRelease(version, item.date, item.markdown, item.url))
  }
  return { markdown, extra, latest, checked, releases: [...releases.values()].sort(newestFirst) }
}

function within(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/** @note Elide only canonical PR links; preserve code and escaped syntax. */
export function readableNotes(markdown: string): string {
  let fence: { marker: string; length: number } | undefined
  let inline = 0
  const span =
    /(?<ticks>\\?`+)|\\[^\n]|(?<!!)\[(?<pr>#[1-9]\d*)\]\(https:\/\/github\.com\/anomalyco\/opencode\/pull\/(?<number>[1-9]\d*)\)/g
  return markdown
    .split(/(?<=\n)/)
    .map((line) => {
      const boundary = /^ {0,3}(`{3,}|~{3,})(.*?)(?:\r?\n)?$/.exec(line)
      if (fence) {
        if (boundary && boundary[1][0] === fence.marker && boundary[1].length >= fence.length && !boundary[2].trim())
          fence = undefined
        return line
      }
      if (boundary && (boundary[1][0] !== "`" || !boundary[2].includes("`"))) {
        fence = { marker: boundary[1][0], length: boundary[1].length }
        inline = 0
        return line
      }
      if (/^(?: {4}|\t)/.test(line)) return line
      return line.replace(span, (value, ticks: string | undefined, pr: string | undefined, number: string) => {
        if (ticks) {
          const escaped = ticks.startsWith("\\")
          const count = ticks.length - (escaped ? 1 : 0)
          if (!inline) inline = escaped ? count - 1 : count
          else if (inline === count) inline = 0
        }
        return !inline && pr === `#${number}` ? pr : value
      })
    })
    .join("")
}
