// Release-notes reader: selection/translation requests with cancellation, the text shown and its motion viewport.
import { usePlugin } from "@opencode/plugin/tui"
import { SyntaxStyle, type ScrollBoxRenderable } from "@opentui/core"
import { batch, createEffect, createMemo, createSignal, on, onCleanup, Show, untrack } from "solid-js"
import { Action } from "./changelog-action"
import type { ChangelogService } from "./changelog-service"
import { createBodyMotion } from "./motion/engine"
import { loading, transitionById } from "./motion/index"
import { errorMessage, type ModelRef } from "./models"
import {
  candidateItems,
  mainNotes,
  readableNotes,
  releaseItems,
  renderItems,
  withoutLeadIn,
  type Release,
} from "./releases"
import { isEnglish, type TranslationSettings } from "./translation"

export type Level = "important" | "personal" | "full"

const FREE_LIMIT = /free.*(?:limit|quota)|free tier can only be used from within opencode/i

export function createReader(input: {
  service: ChangelogService
  releases: () => Release[]
  version: () => string | undefined
  editor: () => string | undefined
  onModelError: (message: string) => void
}) {
  const context = usePlugin()
  const service = input.service
  const theme = context.theme.surface("dialog")
  const release = createMemo(() => input.releases().find((item) => item.version === input.version()))
  const releaseKey = (item = release()) => (item ? `${item.version}:${item.hash}` : "")
  const level = () => service.settings().detail ?? "important"
  const original = () => service.settings().original === true
  const animations = () => service.settings().animations !== false
  const [translated, setTranslated] = createSignal<{
    release: string
    source: string
    text: string
  }>()
  const [selection, setSelection] = createSignal<{
    key: string
    ids: string[]
    busy: boolean
    error: string
  }>({ key: "", ids: [], busy: false, error: "" })
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const [retry, setRetry] = createSignal(0)
  let scroll: ScrollBoxRenderable | undefined
  let pendingVisualUpdate: (() => void) | undefined
  let automaticModelKey: string | undefined
  // Automatic persistence updates the picker, not the identity of the request that just completed.
  const requestModel = createMemo<{ key: string; revision: number }>((previous) => {
    const key = JSON.stringify(service.settings().model)
    if (previous?.key === key) return previous
    const automatic = key === automaticModelKey
    automaticModelKey = undefined
    return {
      key,
      revision: previous && automatic ? previous.revision : (previous?.revision ?? -1) + 1,
    }
  })
  const motion = createBodyMotion(
    context,
    () => {
      const viewport = scroll?.viewport
      if (input.editor() || !viewport || viewport.isDestroyed) return
      return {
        x: viewport.x,
        y: viewport.y,
        width: viewport.width,
        height: viewport.height,
        scrollTop: scroll?.scrollTop,
      }
    },
    animations,
    () => transitionById(service.settings().transition),
    loading,
  )
  const syntax = SyntaxStyle.fromStyles(
    {
      default: { fg: theme.text.muted },
      "markup.heading": { fg: theme.text.base, bold: true },
      "markup.strong": { fg: theme.text.base, bold: true },
      "markup.italic": { fg: theme.text.base, italic: true },
      "markup.link": { fg: theme.text.action.primary.base, underline: true },
      "markup.raw": { fg: theme.text.base },
    },
    context.renderer.nativeScene,
  )
  onCleanup(() => {
    motion.dispose()
    void context.renderer.idle().then(() => syntax.destroy())
  })

  // @note A new release must not freeze the previous text under its loading effect.
  let waitingRelease: string | undefined
  function wait() {
    const key = untrack(() => releaseKey())
    if (waitingRelease !== key && untrack(motion.phase) !== "idle") motion.cancel()
    waitingRelease = key
    motion.wait()
  }
  function reveal(update: () => void, instant = false) {
    if (instant) motion.cancel()
    if (instant || input.editor()) return update()
    const apply = () => {
      if (pendingVisualUpdate === apply) pendingVisualUpdate = undefined
      update()
    }
    pendingVisualUpdate = apply
    motion.wait()
    motion.reveal(apply)
  }
  function rememberModel(model: ModelRef | undefined, settings: TranslationSettings) {
    if (!settings.freeOnly || !model) return
    const key = JSON.stringify(model)
    if (key === JSON.stringify(settings.model)) return
    automaticModelKey = key
    void service.rememberModel(model).catch((cause) => {
      if (!lifetime.signal.aborted) input.onModelError(`Model choice not saved: ${String(cause)}`)
    })
  }

  const parsed = createMemo(() => {
    if (level() === "full") return { items: [], error: "" }
    const item = release()
    try {
      return { items: item ? releaseItems(item) : [], error: "" }
    } catch (cause) {
      return { items: [], error: cause instanceof Error ? cause.message : String(cause) }
    }
  })
  const requestKey = createMemo(() =>
    JSON.stringify([
      releaseKey(),
      level(),
      requestModel().revision,
      service.settings().freeOnly,
      service.settings().selectionPrompt,
      service.settings().language,
      service.settings().prompt,
      original(),
      level() === "personal" ? service.settings().interests : undefined,
      retry(),
    ]),
  )
  const personal = () => (level() === "personal" && selection().key === requestKey() ? selection() : undefined)
  const mainSource = createMemo(() => mainNotes(parsed().items))
  const source = createMemo(() => notes(personal()?.ids ?? []))
  const displayed = createMemo(() => {
    const ready = translated()
    if (
      !original() &&
      !parsed().error &&
      !error() &&
      ready?.release === releaseKey() &&
      (busy() || personal()?.busy || ready.source === source())
    )
      return ready
    return { text: source(), source: source() }
  })
  const presentation = createMemo(() => withoutLeadIn(readableNotes(displayed().text), displayed().source))
  const problem = createMemo(() => {
    if (!error()) return ""
    if (FREE_LIMIT.test(error()))
      return "Free translation unavailable: service limit reached. Showing the original, not a translation."
    if (/timeout|timed out|aborted due to timeout/i.test(error()))
      return "The model did not respond within 3 minutes. Showing the original, not a translation."
    return "Translation failed. Showing the original; details are under Source."
  })

  function notes(ids: string[]) {
    if (level() === "full" || parsed().error) return release()?.markdown ?? ""
    const main = mainSource()
    return ids.length
      ? `${main}\n\n## Matching your interests · ${ids.length}\n\n${renderItems(parsed().items, ids)}`.trim()
      : main
  }

  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const scrollKey = createMemo(() => JSON.stringify([releaseKey(), level(), source()]))
  createEffect(on(scrollKey, () => scroll?.scrollTo(0)))
  createEffect(
    on(requestKey, (key) => {
      const controller = new AbortController()
      onCleanup(() => controller.abort())
      void updateNotes(key, controller.signal)
    }),
  )

  async function updateNotes(key: string, signal: AbortSignal) {
    const item = release()
    const settings = service.settings()
    const currentRelease = releaseKey()
    const plain = original() || isEnglish(settings.language)
    const empty = { key, ids: [], busy: false, error: "" }
    batch(() => {
      setError("")
      setBusy(false)
      setSelection(empty)
    })
    if (!item || parsed().error) return motion.cancel()
    const candidates = level() === "personal" && settings.interests?.trim() ? candidateItems(parsed().items) : []
    function show(source: string, text: string, cached?: boolean, ids?: string[]) {
      reveal(
        () => {
          if (signal.aborted) return
          batch(() => {
            if (ids) setSelection({ ...empty, ids })
            setTranslated({ release: currentRelease, source, text })
          })
        },
        cached && translated()?.release !== currentRelease,
      )
    }
    if (candidates.length) {
      setSelection({ ...empty, busy: true })
      if (!input.editor()) wait()
      try {
        const result = plain
          ? await service.translator.select(item, settings, signal)
          : await service.translator.personal(item, settings, signal)
        if (signal.aborted) return
        const ids = result.ids
        const source = notes(ids)
        const text = "text" in result && typeof result.text === "string" ? result.text : source
        show(source, text, result.cached, ids)
        rememberModel(result.model, settings)
        return
      } catch (cause) {
        if (signal.aborted) return
        motion.cancel()
        // @note Gateway errors may contain the user's private interests.
        setSelection({
          ...empty,
          error: FREE_LIMIT.test(errorMessage(cause))
            ? "Free matching unavailable: service limit reached. Showing highlights."
            : "The model could not match items. Highlights kept.",
        })
      }
    }
    const text = notes([])
    if (!text.trim()) return motion.cancel()
    if (plain) return show(text, text)
    setBusy(true)
    if (!input.editor()) wait()
    try {
      const result = await service.translator.translate(text, settings, signal)
      if (signal.aborted) return
      setBusy(false)
      show(text, result.text, result.cached)
      rememberModel(result.model, settings)
    } catch (cause) {
      if (signal.aborted) return
      setError(cause instanceof Error ? cause.message : String(cause))
      setBusy(false)
      motion.cancel()
    }
  }

  // @note Editors suspend the effect, not the request.
  createEffect(
    on(
      [input.editor, animations],
      ([editor, enabled], previous) => {
        if (!enabled || editor !== previous?.[0]) {
          pendingVisualUpdate?.()
          motion.cancel()
        }
        if (enabled && !editor && (busy() || personal()?.busy)) wait()
      },
      { defer: true },
    ),
  )

  return {
    release,
    level,
    original,
    parsed,
    personal,
    source,
    presentation,
    problem,
    busy,
    error,
    motion,
    syntax,
    scroll: () => scroll,
    setScroll: (value: ScrollBoxRenderable) => (scroll = value),
    reload: () => setRetry((value) => value + 1),
  }
}

export function ChangelogReader(props: {
  reader: ReturnType<typeof createReader>
  notice: string
  onChooseModel: () => void
  onBackdrop: (event: { stopPropagation: () => void }) => void
}) {
  const context = usePlugin()
  const theme = context.theme.surface("dialog")
  const reader = props.reader
  return (
    <>
      <Notice text={props.notice} />
      <Notice text={reader.problem() || reader.personal()?.error} chooseModel={props.onChooseModel} />
      <box
        backgroundColor={context.theme.background.raised.high}
        paddingY={1}
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        onMouseDown={props.onBackdrop}
      >
        <scrollbox
          id="changelog-reader"
          ref={reader.setScroll}
          flexGrow={1}
          flexShrink={1}
          minHeight={0}
          contentOptions={{ minHeight: 0, paddingX: 2 }}
          backgroundColor={context.theme.background.raised.high}
          scrollbarOptions={{ visible: false }}
        >
          <Show when={reader.release()} fallback={<text fg={theme.text.muted}>No releases available</text>}>
            <Show
              when={reader.source().trim()}
              fallback={<text fg={theme.text.muted}>No highlights published. Choose All.</text>}
            >
              <markdown
                content={reader.presentation()}
                syntaxStyle={reader.syntax}
                fg={theme.text.muted}
                conceal
                concealCode
                streaming={false}
              />
            </Show>
          </Show>
        </scrollbox>
      </box>
    </>
  )
}

function Notice(props: { text?: string; chooseModel?: () => void }) {
  const theme = usePlugin().theme.surface("dialog")
  return (
    <Show when={props.text}>
      <box paddingX={2} paddingTop={1} flexShrink={0}>
        <text fg={theme.text.feedback.warning.base} wrapMode="word">
          {props.text}
        </text>
        <Show when={props.chooseModel}>{(choose) => <Action run={choose()}>Choose another model ›</Action>}</Show>
      </box>
    </Show>
  )
}
