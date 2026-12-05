// Plugin-wide state shared by every open changelog window: preferences, caches, translator and the shared source request.
import { rm } from "node:fs/promises"
import type { Plugin } from "@opencode/plugin/tui"
import { cacheFile, cachePaths } from "./changelog-cache"
import { modelKey, type ModelRef } from "./models"
import {
  buildReleases,
  loadChangelog,
  lookupLatest,
  SOURCE_PAGE_PREFIX,
  V2_VERSION,
  type ExtraRelease,
  type Release,
} from "./releases"
import {
  boundedEntries,
  boundedSelectionEntries,
  createTranslator,
  readModel,
  readSettings,
  type TranslationSettings,
} from "./translation"
import { createMemo } from "solid-js"

type Preferences = Partial<TranslationSettings> & { recentModels: ModelRef[]; favoriteModels: ModelRef[] }
type SourceCache = {
  version: 2
  at: number
  latestAt?: number
  markdown: string
  extra: ExtraRelease[]
  latest: string | null
  checked?: string[]
}
export type Loaded = { at: number; releases: Release[]; latest?: string; checked: string[]; failed?: boolean }
const SOURCE_TTL_MS = 60 * 60_000
const MISSING_RECHECK_MS = 5 * 60_000
const MAX_CACHED_BYTES = 4 * 1024 * 1024
const emptySource: SourceCache = { version: 2, at: 0, markdown: "", extra: [], latest: null }
function extraRelease(value: unknown): value is ExtraRelease {
  if (!value || typeof value !== "object") return false
  const { version, date, markdown, url } = value as Partial<ExtraRelease>
  return (
    typeof version === "string" &&
    V2_VERSION.test(version) &&
    typeof date === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    typeof markdown === "string" &&
    typeof url === "string" &&
    url.startsWith(SOURCE_PAGE_PREFIX)
  )
}

function decodeSource(value: unknown): SourceCache | undefined {
  if (!value || typeof value !== "object") return
  const { version, at, markdown, extra, latest, latestAt, checked = [] } = value as Partial<SourceCache>
  if (
    version !== 2 ||
    !Number.isSafeInteger(at) ||
    at! < 0 ||
    at! > Date.now() ||
    typeof markdown !== "string" ||
    !Array.isArray(extra) ||
    !extra.every(extraRelease) ||
    (latest !== null && (typeof latest !== "string" || !V2_VERSION.test(latest))) ||
    (latestAt !== undefined && (!Number.isSafeInteger(latestAt) || latestAt < 0 || latestAt > Date.now())) ||
    !Array.isArray(checked) ||
    !checked.every((item) => typeof item === "string" && V2_VERSION.test(item)) ||
    Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_CACHED_BYTES
  )
    return
  return value as SourceCache
}

export function isFresh(data: Loaded, wanted: readonly (string | undefined)[]): boolean {
  const age = Date.now() - data.at
  if (age >= SOURCE_TTL_MS) return false
  return (
    (!!data.latest || age < MISSING_RECHECK_MS) &&
    [...wanted, data.latest].every(
      (version) =>
        !version ||
        data.releases.some((release) => release.version === version) ||
        (age < MISSING_RECHECK_MS && data.checked.includes(version)),
    )
  )
}

function storedModels(value: unknown): ModelRef[] {
  if (!Array.isArray(value)) return []
  return value
    .flatMap((model) => {
      try {
        return [readModel(model)]
      } catch {
        return []
      }
    })
    .slice(0, 50)
}

export type ChangelogService = ReturnType<typeof createChangelogService>
export function createChangelogService(context: Plugin.Context, open: (version?: string) => void) {
  const configured = readSettings(context.options)
  const [preferences, updatePreferences] = context.storage.store<Preferences>("preferences.v1", {
    initial: { recentModels: [], favoriteModels: [] },
  })
  const paths = cachePaths(context.app.channel)
  function entryCache<T extends { at: number }>(key: string, bound: (raw: unknown) => Record<string, T>) {
    const cache = cacheFile(
      paths,
      key,
      (raw) => (raw && typeof raw === "object" && "entries" in raw ? { entries: bound(raw.entries) } : undefined),
      (current, old) => {
        const entries = { ...old.entries }
        for (const [id, item] of Object.entries(current?.entries ?? {})) {
          if (!entries[id] || entries[id].at <= item.at) entries[id] = item
        }
        return { entries: bound(entries) }
      },
    )
    return {
      ...cache,
      save: (mutate: (draft: { entries: Record<string, T> }) => void) =>
        cache.update((current) => {
          const draft = { entries: { ...current?.entries } }
          mutate(draft)
          return draft
        }),
    }
  }
  const translations = entryCache("translations.v1", boundedEntries)
  const selections = entryCache("selections.v1", boundedSelectionEntries)
  const sources = cacheFile(paths, "source.v2", decodeSource, (current, incoming) =>
    current && current.at >= incoming.at ? current : incoming,
  )
  let legacyRemoval: Promise<void> | undefined
  const installed = V2_VERSION.test(context.app.version) ? context.app.version : undefined
  const translator = createTranslator(
    context.client,
    () => translations.read() ?? { entries: {} },
    translations.save,
    {
      read: () => selections.read() ?? { entries: {} },
      save: selections.save,
    },
    () => context.location?.directory,
  )
  const settings = createMemo(() => {
    // @legacy The earlier paid default was saved even if the user did not pick it.
    const oldDefault =
      context.options.model === undefined &&
      preferences.model?.providerID === "openai" &&
      preferences.model.id === "gpt-6-luna" &&
      !storedModels(preferences.recentModels).length
    const values: Partial<TranslationSettings> = {}
    for (const key of Object.keys(configured) as Array<keyof TranslationSettings>) {
      if (key === "selectionPrompt" || (oldDefault && (key === "model" || key === "freeOnly"))) continue
      const value = preferences[key]
      if (value === undefined) continue
      try {
        readSettings({ ...configured, [key]: value })
        Object.assign(values, { [key]: value })
      } catch {}
    }
    // @note A configured free-only flag belongs to its model, not a model picked later.
    return readSettings({
      ...configured,
      ...values,
      freeOnly: values.model ? values.freeOnly : (values.freeOnly ?? configured.freeOnly),
    })
  })
  const updateSettings = async (patch: Partial<TranslationSettings>) => {
    const checked = readSettings({ ...settings(), ...patch })
    await updatePreferences((draft) => {
      for (const key of Object.keys(patch) as Array<keyof TranslationSettings>) {
        if (key !== "selectionPrompt") Object.assign(draft, { [key]: checked[key] })
      }
      const model = checked.model
      if ("model" in patch && model)
        draft.recentModels = [model, ...withoutModel(storedModels(draft.recentModels), model)].slice(0, 10)
    })
  }
  const lifetime = new AbortController()
  let sourceMemo: SourceCache | undefined
  let loadedSource: Loaded | undefined
  let latestCheckedAt = 0
  const savedSource = () => {
    const source = sources.read()
    if (sourceMemo === source) return loadedSource
    sourceMemo = source
    loadedSource = undefined
    if (!source?.at) return
    try {
      loadedSource = {
        at: source.at,
        releases: buildReleases(source),
        latest: source.latest ?? undefined,
        checked: source.checked ?? [],
      }
    } catch {}
    return loadedSource
  }
  const needsLatest = () => Date.now() - Math.max(sources.read()?.latestAt ?? 0, latestCheckedAt) >= MISSING_RECHECK_MS
  const needsRefresh = (cached: Loaded, wanted: readonly (string | undefined)[]) =>
    needsLatest() || !isFresh(cached, wanted)
  async function refresh(signal: AbortSignal, cached: Loaded | undefined, wanted: readonly (string | undefined)[]) {
    const started = Date.now()
    const checking = !!cached && needsLatest()
    const newest = checking ? await lookupLatest(signal) : undefined
    if (checking) latestCheckedAt = Date.now()
    const failed = checking ? !newest : cached?.failed
    const latest = newest ?? cached?.latest
    const current = cached && { ...cached, latest }
    const fresh = current && isFresh(current, wanted)
    const source = fresh ? current : await loadChangelog(signal, wanted, cached ? (latest ?? null) : undefined)
    const at = fresh ? current.at : Date.now()
    if (!cached) latestCheckedAt = at
    if (!fresh || newest)
      await sources
        .update((disk) => {
          if (signal.aborted || (disk && disk.at > started)) return
          const info = { latest: source.latest ?? null, latestAt: latestCheckedAt || disk?.latestAt }
          if ("markdown" in source) return { ...source, releases: undefined, ...info, version: 2, at }
          if (disk?.at === at) return { ...disk, ...info }
        })
        .catch(() => {})
    const result = { at, releases: source.releases, latest: source.latest, checked: source.checked }
    if (sources.read()?.at === at) {
      sourceMemo = sources.read()
      loadedSource = result
    }
    return { ...result, failed }
  }
  let warm: Promise<Loaded> | undefined
  return {
    installed,
    open,
    settings,
    translator,
    updateSettings,
    rememberModel: (model: ModelRef) =>
      updatePreferences((draft) => {
        draft.model = model
      }),
    recent: () => storedModels(preferences.recentModels),
    favorites: () => storedModels(preferences.favoriteModels),
    toggleFavorite: (model: ModelRef) =>
      updatePreferences((draft) => {
        const values = storedModels(draft.favoriteModels)
        const remaining = withoutModel(values, model)
        draft.favoriteModels = values.length > remaining.length ? remaining : [model, ...remaining].slice(0, 50)
      }),
    clearCaches() {
      latestCheckedAt = 0
      return Promise.all([
        translations.update(() => ({ entries: {} })),
        selections.update(() => ({ entries: {} })),
        sources.update(() => emptySource),
      ])
    },
    openCaches: () =>
      Promise.all([
        translations.open(),
        selections.open(),
        sources.open(),
        (legacyRemoval ??= rm(paths.legacy("source.v1"), { force: true }).catch(() => {
          legacyRemoval = undefined
        })),
      ]),
    cached: savedSource,
    needsRefresh,
    load(signal: AbortSignal, cached: Loaded | undefined, wanted: readonly (string | undefined)[]) {
      if (!cached) return refresh(AbortSignal.any([signal, lifetime.signal]), undefined, wanted)
      const task = (warm?.catch(() => cached) ?? Promise.resolve(cached))
        .then((current) =>
          isFresh(current, wanted) && !needsLatest() ? current : refresh(lifetime.signal, current, wanted),
        )
        .finally(() => {
          if (warm === task) warm = undefined
        })
      return (warm = task)
    },
    dispose: () => lifetime.abort(),
  }
}

function withoutModel(values: ModelRef[], model: ModelRef) {
  const key = modelKey(model)
  return values.filter((item) => modelKey(item) !== key)
}
