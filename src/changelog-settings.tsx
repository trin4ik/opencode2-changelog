// Settings panel and the three text editors (translation prompt, interests, language list) of the changelog window.
import { usePlugin } from "@opencode/plugin/tui"
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createSignal, For, onCleanup, Show } from "solid-js"
import { Action } from "./changelog-action"
import type { ChangelogService } from "./changelog-service"
import { transitionById, transitions } from "./motion/index"
import { DEFAULT_LANGUAGES, DEFAULT_PROMPT, type TranslationSettings } from "./translation"

export type Editor = "version" | "language" | "view" | "source" | "prs" | "settings" | TextField | undefined
const fields = {
  prompt: {
    title: "Translation prompt",
    limit: 16000,
    initial: DEFAULT_PROMPT,
    reset: "Restore default prompt",
    help: "{language} is replaced with the selected language.",
  },
  interests: {
    title: "My interests",
    limit: 4000,
    initial: "",
    reset: "Clear",
    help: "Used by the For me view. The text is sent to the selected model.",
  },
  languages: {
    title: "Languages",
    limit: 1500,
    initial: DEFAULT_LANGUAGES.join("\n"),
    reset: "Restore default list",
    help: "Language codes, one per line, for example en, ru, zh-Hans.",
  },
}
type TextField = keyof typeof fields
export function createSettingsEditor(input: {
  service: ChangelogService
  editor: () => Editor
  setEditor: (value: Editor) => void
  reload: () => void
}) {
  const context = usePlugin()
  const service = input.service
  const dimensions = useTerminalDimensions()
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal("")
  const [index, setIndex] = createSignal(0)
  const [textDraft, setTextDraft] = createSignal("")
  let scroll: ScrollBoxRenderable | undefined
  let promptInput: TextareaRenderable | undefined
  let disposed = false
  onCleanup(() => (disposed = true))

  const field = () => fields[input.editor() as TextField]
  async function save(patch: Partial<TranslationSettings>, target?: Editor) {
    if (saving()) return
    setSaving(true)
    setError("")
    try {
      await service.updateSettings(patch)
      if (target && !disposed && input.editor() === target) input.setEditor("settings")
    } catch (cause) {
      if (!disposed)
        setError(
          target === "interests"
            ? "Could not save interests. Try again."
            : cause instanceof Error
              ? cause.message
              : String(cause),
        )
    } finally {
      if (!disposed) setSaving(false)
    }
  }

  function openText(editor: TextField) {
    const value = service.settings()[editor]
    setTextDraft(Array.isArray(value) ? value.join("\n") : (value ?? ""))
    setError("")
    input.setEditor(editor)
  }
  const openInterests = () => openText("interests")

  const animations = () => service.settings().animations !== false
  const actions = () => [
    { title: fields.prompt.title, key: "p", run: () => openText("prompt") },
    { title: fields.languages.title, key: "l", run: () => openText("languages") },
    { title: "My interests", key: "i", run: openInterests },
    { title: `Animations · ${animations() ? "on" : "off"}`, key: "a", run: () => save({ animations: !animations() }) },
    {
      title: `Transition · ${transitionById(service.settings().transition).title}`,
      key: "t",
      run: () => {
        const current = transitions.indexOf(transitionById(service.settings().transition))
        return save({ transition: transitions[(current + 1) % transitions.length]!.id })
      },
    },
    {
      title: "Reset cache (debug)",
      key: "x",
      run: async () => {
        try {
          await service.clearCaches()
        } catch (cause) {
          if (!disposed) setError(cause instanceof Error ? cause.message : String(cause))
          return
        }
        if (disposed) return
        input.setEditor(undefined)
        input.reload()
        context.ui.toast.show({ message: "Cache reset: translating again", variant: "info" })
      },
    },
    {
      title: `Original · ${service.settings().original ? "on" : "off"}`,
      key: "o",
      run: () => save({ original: !service.settings().original }),
    },
    { title: "Source", key: "c", run: () => input.setEditor("source") },
  ]

  function Panel() {
    const theme = context.theme.surface("dialog")
    return (
      <Show
        when={field()}
        keyed
        fallback={
          <scrollbox
            ref={(value: ScrollBoxRenderable) => (scroll = value)}
            marginTop={1}
            maxHeight={Math.max(3, dimensions().height - 10)}
            scrollbarOptions={{ visible: false }}
          >
            <For each={actions()}>
              {(item, row) => (
                <Action
                  wrap="none"
                  focused={row() === index()}
                  run={() => {
                    setIndex(row())
                    item.run()
                  }}
                >{`${item.key} ${item.title}`}</Action>
              )}
            </For>
          </scrollbox>
        }
      >
        {(field) => (
          <box flexGrow={1} minHeight={0}>
            <text fg={theme.text.muted} wrapMode="word" marginBottom={1}>
              {field.help}
            </text>
            <textarea
              ref={(value: TextareaRenderable) => (promptInput = value)}
              focused
              initialValue={textDraft()}
              flexGrow={1}
              minHeight={2}
              wrapMode="word"
              textColor={theme.text.formfield.base}
              backgroundColor={theme.background.formfield.base}
              focusedTextColor={theme.text.formfield.focused}
              focusedBackgroundColor={theme.background.formfield.focused}
              onContentChange={(value: unknown) => {
                const text = typeof value === "string" ? value : (promptInput?.plainText ?? "")
                const bounded = text.slice(0, field.limit)
                setTextDraft(bounded)
                if (text !== bounded) promptInput?.setText(bounded)
              }}
            />
            <box flexDirection="row" flexWrap="wrap" gap={2} paddingTop={1}>
              <Action
                run={() => {
                  setTextDraft(field.initial)
                  promptInput?.setText(field.initial)
                }}
              >
                {field.reset}
              </Action>
              <text fg={theme.text.muted}>{`${textDraft().length}/${field.limit}`}</text>
            </box>
          </box>
        )}
      </Show>
    )
  }
  return {
    Panel,
    saving,
    error,
    setError,
    runFocused: () => void actions()[index()]?.run(),
    editingText: () => Boolean(field()),
    title: () => (input.editor() === "settings" ? "Settings" : field()?.title),
    actions,
    save,
    submit() {
      const key = input.editor() as TextField
      const text = textDraft()
      if (key === "languages")
        return save(
          {
            languages: text
              .split(/[\n,]+/)
              .map((code) => code.trim())
              .filter(Boolean),
          },
          key,
        )
      if (key === "interests" || key === "prompt") return save({ [key]: text }, key)
    },
    openInterests,
    move(bind: string) {
      const count = actions().length
      setIndex((value) => (value + (bind === "up" || bind === "pageup" ? count - 1 : 1)) % count)
      scroll?.scrollTo(Math.max(0, index() - Math.max(2, dimensions().height - 11)))
    },
  }
}
