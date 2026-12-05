// Changelog window, reader controls and modal keymap.
import { usePlugin } from "@opencode/plugin/tui"
import { TextAttributes, type BoxRenderable, type ScrollBoxRenderable, type TextRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { Action } from "./changelog-action"
import { createModelPicker } from "./changelog-model"
import { ChangelogReader, createReader, type Level } from "./changelog-reader"
import type { ChangelogService } from "./changelog-service"
import { createSettingsEditor, type Editor } from "./changelog-settings"
import { compareVersions, type Release } from "./releases"
import { DEFAULT_LANGUAGES, readSettings } from "./translation"

// The host's own Spinner frames and interval (packages/tui/src/component/spinner.tsx); "⋯" without animations.
const SPINNER_FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
const pickerKeys = { version: "v", language: "l", view: "d" }
const views = [
  { title: "Highlights", key: "1", detail: "important" as const },
  { title: "For me", key: "2", detail: "personal" as const },
  { title: "All", key: "3", detail: "full" as const },
]

function moveIndex(bind: string, index: number, last: number, page: number) {
  if (bind === "home") return 0
  if (bind === "end") return Math.max(0, last)
  const step = bind === "pageup" ? -page : bind === "pagedown" ? page : bind === "up" ? -1 : 1
  return Math.max(0, Math.min(last, index + step))
}

export function ChangelogDialog(props: {
  service: ChangelogService
  releases: Release[]
  latest?: string
  initialVersion?: string
  refreshing?: boolean
  refreshFailed?: boolean
}) {
  const context = usePlugin()
  const service = props.service
  const theme = context.theme.surface("dialog")
  const formfield = {
    textColor: theme.text.formfield.base,
    backgroundColor: theme.background.formfield.base,
    focusedTextColor: theme.text.formfield.focused,
    focusedBackgroundColor: theme.background.formfield.focused,
  }
  const dimensions = useTerminalDimensions()
  const has = (value?: string) => !!value && props.releases.some((item) => item.version === value)
  const openedVersion = props.releases[0]?.version
  const openedLatest = props.latest
  const missingLatest = !has(openedLatest)
  const [chosen, setChosen] = createSignal<string>()
  const newer = createMemo(() => {
    const shown = props.initialVersion ?? openedVersion
    const latest = props.latest
    if (!latest || !shown || compareVersions(latest, shown) <= 0) return
    if (!openedLatest || compareVersions(latest, openedLatest) > 0) return latest
    return missingLatest && latest === openedLatest && has(latest) ? latest : undefined
  })
  const version = createMemo(
    () =>
      chosen() ??
      (has(props.initialVersion) ? props.initialVersion : undefined) ??
      (!props.initialVersion && has(newer()) ? newer() : has(openedVersion) ? openedVersion : undefined) ??
      props.releases[0]?.version,
  )
  const missingNotice = createMemo(() => {
    const shown = version() ?? "—"
    if (props.initialVersion && !has(props.initialVersion) && chosen() === undefined)
      return `No notes for ${props.initialVersion} — showing ${shown}.`
    const newest = props.releases[0]?.version
    if (version() !== newest) return ""
    const expected = [props.latest, service.installed]
      .filter((value): value is string => !!value && !has(value) && (!newest || compareVersions(value, newest) > 0))
      .sort((left, right) => compareVersions(right, left))[0]
    return expected ? `Notes for ${expected} are not published yet — showing ${shown}.` : ""
  })

  const animated = () => service.settings().animations !== false
  const [spinnerFrame, setSpinnerFrame] = createSignal(0)
  createEffect(() => {
    if (!props.refreshing || !animated()) return
    const timer = setInterval(() => setSpinnerFrame((frame) => frame + 1), 80)
    onCleanup(() => clearInterval(timer))
  })
  const [updateStatus, setUpdateStatus] = createSignal("")
  createEffect(
    on(
      () => [props.refreshing, newer(), props.refreshFailed] as const,
      ([refreshing, next, failed]) => {
        if (refreshing || (!failed && !next)) return
        setUpdateStatus(
          failed
            ? "Could not check for updates"
            : !props.initialVersion && !chosen() && version() === next
              ? `Showing ${next} — new release`
              : `${next} available`,
        )
        const timer = setTimeout(() => setUpdateStatus(""), 5_000)
        onCleanup(() => clearTimeout(timer))
      },
    ),
  )

  const [editor, setEditorValue] = createSignal<Editor>()
  const [action, setAction] = createSignal<number>()
  let sourceBack: Editor
  function setEditor(value: Editor) {
    if (!value && editor()) setAction(undefined)
    if (value === "source" && editor() !== "prs") sourceBack = editor() === "settings" ? "settings" : undefined
    setEditorValue(value)
  }
  const reader = createReader({
    service,
    releases: () => props.releases,
    version,
    editor,
    onModelError: (message) => settings.setError(message),
  })
  const settings = createSettingsEditor({ service, editor, setEditor, reload: reader.reload })
  const modelPicker = createModelPicker(service, version)
  const [query, setQuery] = createSignal("")
  const [selected, setSelected] = createSignal(0)
  const [draft, setDraft] = createSignal(service.settings().language)
  const [languageError, setLanguageError] = createSignal("")
  const [languageSaving, setLanguageSaving] = createSignal(false)
  const [customLanguage, setCustomLanguage] = createSignal(false)
  const languages = createMemo(() =>
    service.settings().languages.map((code) => {
      try {
        const label = new Intl.DisplayNames([code], { type: "language" }).of(code) ?? code
        const name = DEFAULT_LANGUAGES.includes(code) ? label.charAt(0).toLocaleUpperCase(code) + label.slice(1) : label
        return { code, name }
      } catch {
        return { code, name: code }
      }
    }),
  )
  const inlinePicker = () => editor() === "language" || editor() === "version" || editor() === "view"
  const readerVisible = () => !editor() || inlinePicker()
  let root: BoxRenderable | undefined
  let toolbar: BoxRenderable | undefined
  const anchors: Partial<Record<string, TextRenderable>> = {}
  let languageScroll: ScrollBoxRenderable | undefined
  let sourceScroll: ScrollBoxRenderable | undefined
  let disposed = false
  onCleanup(() => (disposed = true))

  const height = () => Math.max(1, Math.min(Math.floor(dimensions().height * 0.6) - 2, dimensions().height - 10))
  const matches = createMemo(() =>
    props.releases.filter((item) => `${item.version} ${item.date}`.toLowerCase().includes(query().toLowerCase())),
  )
  const pickerRows = () => Math.max(1, Math.min(5, height() - 2))
  const pickerStart = () => Math.max(0, selected() - pickerRows() + 1)
  const prLinks = () =>
    (reader.release()?.prs ?? []).map((id) => ({ id, url: `https://github.com/anomalyco/opencode/pull/${id}` }))
  const readingStatus = () => {
    if (modelPicker.loading()) return "Loading models…"
    if (reader.parsed().error) return "Showing the full original · c details"
    const personal = reader.personal()
    if (personal?.busy || reader.busy()) {
      const spinner = animated() ? `${SPINNER_FRAMES[reader.motion.frame() % SPINNER_FRAMES.length]} ` : ""
      return `${spinner}${personal?.busy ? "Matching your interests…" : "Translating…"}`
    }
    return reader.error() || personal?.error ? "m · choose model   r · retry" : ""
  }
  const problem = () => reader.parsed().error || reader.error() || reader.personal()?.error
  const sourcePanel = () => (editor() === "source" || editor() === "prs" ? editor() : undefined)
  function choose(item: Release) {
    context.renderer.clearSelection()
    setChosen(item.version)
    setEditor(undefined)
  }

  const pickerPosition = createMemo(() => {
    const kind = editor()
    dimensions()
    if (kind !== "version" && kind !== "language" && kind !== "view") return { left: 2, top: 2, width: 32 }
    const anchor = anchors[pickerKeys[kind]]
    const availableWidth = root?.width || Math.max(20, dimensions().width - 8)
    const width = Math.min(kind === "version" ? 40 : kind === "language" ? 29 : 24, availableWidth - 2)
    return {
      left: Math.max(1, Math.min((anchor?.x ?? 2) - (root?.x ?? 0), availableWidth - width - 1)),
      // @note The status row can disappear with a picker open; only its presence, not its animation, affects placement.
      top:
        1 +
        Number(Boolean(props.refreshing || updateStatus())) +
        (anchor && toolbar ? anchor.y - toolbar.y + anchor.height : 1),
      width,
    }
  })
  const pickerHeight = () =>
    Math.min(
      Math.max(4, dimensions().height - 8),
      editor() === "language" ? (customLanguage() || languageError() ? 12 : 8) : editor() === "version" ? 9 : 5,
    )

  async function applyLanguage(language = draft()) {
    if (languageSaving()) return
    try {
      const next = readSettings({ ...service.settings(), language: language.trim() })
      context.renderer.clearSelection()
      setLanguageSaving(true)
      setLanguageError("")
      // @note Cached replies settle immediately, so restore the animated viewport before changing language.
      setEditor(undefined)
      await service.updateSettings({ language: next.language, original: false })
      if (!disposed && editor() === "language") setEditor(undefined)
    } catch (cause) {
      if (!disposed) {
        if (!editor()) setEditor("language")
        setLanguageError(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      if (!disposed) setLanguageSaving(false)
    }
  }

  function selectLanguage() {
    const item = languages()[selected()]
    if (item) return applyLanguage(item.code)
    setCustomLanguage(true)
  }

  function openPicker(kind: keyof typeof pickerKeys) {
    if (kind === "version") {
      setQuery("")
      setSelected(
        Math.max(
          0,
          props.releases.findIndex((item) => item.version === version()),
        ),
      )
    } else if (kind === "language") {
      const code = service.settings().language
      setDraft(code)
      setSelected(
        Math.max(
          0,
          languages().findIndex((item) => item.code === code),
        ),
      )
      setCustomLanguage(false)
      setLanguageError("")
    } else setSelected(views.findIndex((view) => view.detail === reader.level()))
    setEditor(kind)
  }

  function pickView(detail: Level) {
    void settings.save({ detail })
    setEditor(undefined)
  }

  function copyText(text: string, message: string) {
    if (!text) return
    const copied = context.renderer.copyToClipboardOSC52(text)
    context.ui.toast.show({
      message: copied ? message : "Clipboard unavailable",
      variant: copied ? "success" : "warning",
    })
  }
  const copySource = () => copyText(reader.release()?.url ?? "", "Link copied")
  const copyOriginal = () => copyText(reader.release()?.markdown ?? "", "Original copied")
  const copyPRs = () =>
    copyText(
      prLinks()
        .map(({ id, url }) => `#${id} ${url}`)
        .join("\n"),
      "PR list copied",
    )

  const actions = [
    { title: "Version", key: "v", run: () => openPicker("version"), label: () => `Version ${version() ?? "—"} ▾` },
    { title: "Language", key: "l", run: () => openPicker("language"), label: languageLabel },
    { title: "View", key: "d", run: () => openPicker("view"), label: viewLabel },
    {
      title: "Model",
      key: "m",
      run: modelPicker.open,
      label: () => `Model ${service.settings().model?.id ?? "default"} ▾`,
    },
    { title: "Settings", key: "s", run: () => setEditor("settings"), label: () => "⚙" },
  ]
  function languageLabel() {
    if (reader.original()) return "EN · original ▾"
    const code = service.settings().language
    return `${languages().find((item) => item.code === code)?.name ?? code} ▾`
  }
  function viewLabel() {
    const personal = reader.personal()
    const suffix =
      service.settings().interests?.trim() && personal && !personal.busy && !personal.error
        ? ` +${personal.ids.length}`
        : ""
    return `${views.find((view) => view.detail === reader.level())?.title}${suffix} ▾`
  }

  function shortcut(bind: string, title: string, run: () => unknown, enabled = true) {
    return {
      bind,
      title,
      enabled,
      run: () => {
        void run()
      },
    }
  }
  context.keymap.layer(() => ({
    mode: "modal",
    priority: 10,
    commands: [
      shortcut("ctrl+s", "Save prompt", settings.submit, settings.editingText()),
      shortcut("escape", "Back / close", () => {
        if (!editor()) return context.ui.dialog.clear()
        setEditor(
          editor() === "prs"
            ? "source"
            : editor() === "source"
              ? sourceBack
              : settings.editingText()
                ? "settings"
                : undefined,
        )
      }),
      ...["up", "down", "pageup", "pagedown", "home", "end"].map((bind) => ({
        bind,
        run: () => {
          if (settings.editingText()) return false as const
          if (editor() === "view")
            return void setSelected((index) =>
              bind === "home" ? 0 : bind === "end" ? 2 : (index + (bind === "up" || bind === "pageup" ? 2 : 1)) % 3,
            )
          if (editor() === "settings") return settings.move(bind)
          if (editor() === "language") {
            if (customLanguage()) return false as const
            setSelected((value) => moveIndex(bind, value, languages().length, 5))
            languageScroll?.scrollTo(Math.max(0, selected() - 4))
            return
          }
          if (editor() === "version")
            return void setSelected((value) => moveIndex(bind, value, matches().length - 1, pickerRows()))
          const target = editor() === "source" || editor() === "prs" ? sourceScroll : reader.scroll()
          if (bind === "home" || bind === "end") target?.scrollTo(bind === "home" ? 0 : Infinity)
          else target?.scrollBy(bind === "up" ? -1 : bind === "down" ? 1 : bind === "pageup" ? -height() : height())
        },
      })),
      {
        bind: "return",
        run: () => {
          if (settings.editingText()) return false as const
          if (editor() === "view") return pickView(views[selected()].detail)
          if (editor() === "source") return copySource()
          if (editor() === "prs") return copyPRs()
          if (editor() === "settings") return settings.runFocused()
          if (editor() === "language") return customLanguage() ? applyLanguage() : selectLanguage()
          if (editor() === "version") {
            const item = matches()[selected()]
            return item && choose(item)
          }
          const current = action()
          if (current !== undefined) return actions[current]?.run()
          context.ui.dialog.clear()
        },
      },
      ...["tab", "shift+tab"].map((bind) => ({
        bind,
        enabled: !editor(),
        run: () =>
          void setAction((index) => {
            const direction = bind === "tab" ? 1 : -1
            return ((index ?? (direction > 0 ? -1 : 0)) + direction + actions.length) % actions.length
          }),
      })),
      ...actions.map((item) => shortcut(item.key, item.title, item.run, !editor())),
      ...views.map((item) =>
        shortcut(item.key, item.title, () => pickView(item.detail), !editor() || editor() === "view"),
      ),
      shortcut("c", "Source", () => setEditor("source"), !editor()),
      shortcut("b", "Copy original", copyOriginal, editor() === "source"),
      shortcut("p", "Show PRs", () => setEditor("prs"), editor() === "source"),
      ...settings.actions().map((item) => shortcut(item.key, item.title, item.run, editor() === "settings")),
      shortcut("r", "Retry", reader.reload, !editor() && Boolean(reader.error() || reader.personal()?.error)),
      shortcut(
        "i",
        "Edit interests",
        settings.openInterests,
        !editor() && reader.level() === "personal" && !service.settings().interests?.trim(),
      ),
    ],
  }))

  return (
    <box
      ref={(node: BoxRenderable) => (root = node)}
      backgroundColor={theme.background.base}
      maxHeight={Math.max(6, dimensions().height - 4)}
      height={settings.editingText() ? Math.max(6, dimensions().height - 4) : undefined}
    >
      <box flexDirection="row" justifyContent="space-between" paddingX={2} flexShrink={0}>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
          {settings.title() ?? `What's new · ${version() ?? ""}`}
        </text>
        <Action secondary run={() => context.ui.dialog.clear()}>
          ×
        </Action>
      </box>
      <Show when={props.refreshing || updateStatus()}>
        {/* @note One row: the dropdown anchor below assumes the status takes exactly one line. */}
        <text
          paddingX={2}
          flexShrink={0}
          wrapMode="none"
          fg={props.refreshFailed ? theme.text.feedback.warning.base : theme.text.muted}
        >
          {props.refreshing
            ? `${animated() ? SPINNER_FRAMES[spinnerFrame() % SPINNER_FRAMES.length] : "⋯"} Checking for new release notes…`
            : updateStatus()}
        </text>
      </Show>
      <box
        ref={(node: BoxRenderable) => (toolbar = node)}
        visible={readerVisible()}
        flexDirection="row"
        flexWrap="wrap"
        paddingX={2}
        gap={1}
        flexShrink={0}
      >
        <For each={actions}>
          {(item, index) => (
            <Action
              focused={index() === action() && !editor()}
              anchor={(node) => (anchors[item.key] = node)}
              run={(event) => {
                event.stopPropagation()
                setAction(index())
                item.run()
              }}
            >
              {item.label()}
            </Action>
          )}
        </For>
      </box>
      <box
        visible={Boolean(editor())}
        position={inlinePicker() ? "absolute" : "relative"}
        left={inlinePicker() ? pickerPosition().left : undefined}
        top={inlinePicker() ? pickerPosition().top : undefined}
        width={inlinePicker() ? pickerPosition().width : undefined}
        height={inlinePicker() ? pickerHeight() : undefined}
        zIndex={inlinePicker() ? 10 : undefined}
        onMouseDown={(event) => {
          if (inlinePicker()) event.stopPropagation()
        }}
        border={inlinePicker()}
        borderStyle="single"
        borderColor={theme.text.muted}
        backgroundColor={inlinePicker() ? theme.background.base : undefined}
        paddingX={inlinePicker() ? 1 : 2}
        flexShrink={1}
        flexGrow={editor() && !inlinePicker() ? 1 : 0}
        minHeight={0}
      >
        <Show when={editor() === "view"}>
          <For each={views}>
            {(item, index) => (
              <Action focused={index() === selected()} run={() => pickView(item.detail)}>
                {`${item.key} ${item.title}${item.detail === reader.level() ? " ✓" : ""}`}
              </Action>
            )}
          </For>
        </Show>
        <Show when={sourcePanel()} keyed>
          {(panel) => (
            <scrollbox
              ref={(node: ScrollBoxRenderable) => (sourceScroll = node)}
              maxHeight={height() + 2}
              contentOptions={{ gap: 1 }}
              scrollbarOptions={{ visible: false }}
            >
              {panel === "source" ? (
                <>
                  <text fg={theme.text.base}>
                    {reader.release()?.url.includes("/releases/tag/")
                      ? "Source · GitHub Release"
                      : "Source · CHANGELOG.md"}
                  </text>
                  <text fg={theme.text.muted} wrapMode="word">
                    {`${reader.release()?.date ?? "—"} · ${reader.release()?.prs.length ?? 0} PRs mentioned`}
                  </text>
                  <text fg={theme.text.action.primary.base} wrapMode="char">
                    {reader.release()?.url ?? "Source unavailable"}
                  </text>
                  <Show when={problem()}>
                    <text fg={theme.text.feedback.warning.base} wrapMode="word">
                      {problem()}
                    </text>
                  </Show>
                  <Action run={copySource}>Enter · copy link</Action>
                  <Action run={copyOriginal}>b · copy English original</Action>
                  <Action run={() => setEditor("prs")}>p · PRs and links ›</Action>
                </>
              ) : (
                <>
                  <text fg={theme.text.base}>PRs · original links</text>
                  <Action run={copyPRs}>Enter · copy list</Action>
                  <For each={prLinks()} fallback={<text fg={theme.text.muted}>No PRs listed</text>}>
                    {(pr) => (
                      <Action
                        wrap="char"
                        run={() => copyText(pr.url, "PR link copied")}
                      >{`#${pr.id} · ${pr.url}`}</Action>
                    )}
                  </For>
                </>
              )}
            </scrollbox>
          )}
        </Show>
        <Show when={editor() === "settings" || settings.editingText()}>
          <settings.Panel />
        </Show>
        <Show when={editor() === "version"}>
          <>
            <input
              focused
              value={query()}
              placeholder="Search version or date"
              marginBottom={1}
              {...formfield}
              onInput={(value) => {
                setQuery(value)
                setSelected(0)
              }}
            />
            <For
              each={matches().slice(pickerStart(), pickerStart() + pickerRows())}
              fallback={<text fg={theme.text.muted}>Version not found</text>}
            >
              {(item, index) => (
                <Action focused={pickerStart() + index() === selected()} run={() => choose(item)}>
                  {`${item.version} · ${item.date}${item.version === service.installed ? " · installed" : ""}${item.version === version() ? " ✓" : ""}`}
                </Action>
              )}
            </For>
          </>
        </Show>
        <Show when={editor() === "language"}>
          <>
            <scrollbox ref={(value: ScrollBoxRenderable) => (languageScroll = value)} maxHeight={5}>
              <For each={languages()}>
                {(item, index) => (
                  <Action focused={index() === selected()} run={() => void applyLanguage(item.code)}>
                    {`${item.name} · ${item.code}${service.settings().language === item.code ? " ✓" : ""}`}
                  </Action>
                )}
              </For>
            </scrollbox>
            <Action
              focused={selected() === languages().length}
              muted
              run={() => {
                setSelected(languages().length)
                setCustomLanguage(true)
              }}
            >
              Other language…
            </Action>
            <Show when={customLanguage()}>
              <input
                focused
                value={draft()}
                maxLength={80}
                placeholder="BCP 47 tag or language name"
                {...formfield}
                onInput={setDraft}
              />
              <Action run={() => void applyLanguage()}>Enter · apply language</Action>
            </Show>
            <text visible={languageSaving()} fg={theme.text.muted}>
              Saving…
            </text>
            <text visible={Boolean(languageError())} fg={theme.text.feedback.error.base}>
              {languageError()}
            </text>
          </>
        </Show>
        <text visible={settings.saving()} fg={theme.text.muted}>
          Saving settings…
        </text>
        <text visible={Boolean(settings.error())} fg={theme.text.feedback.error.base} wrapMode="none">
          {`Settings not saved: ${settings.error()}`}
        </text>
      </box>
      <Show when={readerVisible()}>
        <ChangelogReader
          reader={reader}
          notice={missingNotice()}
          onChooseModel={modelPicker.open}
          onBackdrop={(event) => {
            if (inlinePicker()) {
              event.stopPropagation()
              setEditor(undefined)
            }
          }}
        />
      </Show>
      <box paddingX={2} flexShrink={0}>
        <Show when={settings.editingText()}>
          <box flexDirection="row" gap={2}>
            <Action run={() => void settings.submit()}>Ctrl+S save</Action>
            <Action secondary run={() => setEditor("settings")}>
              Esc cancel
            </Action>
          </box>
        </Show>
        <Show when={!settings.editingText()}>
          <text
            selectable={false}
            fg={problem() ? theme.text.feedback.warning.base : theme.text.muted}
            wrapMode="none"
            onMouseUp={() => {
              if (reader.error() || reader.personal()?.error) reader.reload()
              else if (reader.parsed().error) setEditor("source")
            }}
          >
            {editor() === "settings"
              ? "↑/↓ select · Enter open · Esc back"
              : (!editor() && readingStatus()) ||
                (dimensions().width < 80 ? "↑↓ · s settings · esc close" : "↑/↓ scroll · s settings · enter/esc close")}
          </text>
        </Show>
      </box>
    </box>
  )
}
