// Host model and variant pickers, with favorites and return to the release.
import type { ModelInfo } from "@opencode/client"
import { usePlugin } from "@opencode/plugin/tui"
import { createSignal, onCleanup } from "solid-js"
import type { ChangelogService } from "./changelog-service"
import { errorMessage, freeCandidates, isFree, loadModels, modelKey, type ModelRef } from "./models"

export function createModelPicker(service: ChangelogService, version: () => string | undefined) {
  const context = usePlugin()
  const [loading, setLoading] = createSignal(false)
  let controller: AbortController | undefined
  onCleanup(() => controller?.abort())
  async function open() {
    controller?.abort()
    const current = new AbortController()
    controller = current
    setLoading(true)
    const models = await loadModels(context.client, current.signal, () => context.location?.directory).catch(
      (cause) => {
        if (!current.signal.aborted) toast("Could not load models", cause)
      },
    )
    if (current.signal.aborted) return
    setLoading(false)
    if (!models) return
    const reopen = version()
    try {
      const picked = await pick(models)
      if (picked) await service.updateSettings(picked)
    } catch (cause) {
      toast("Model choice not saved", cause)
    }
    service.open(reopen)
  }
  function toast(message: string, cause: unknown) {
    context.ui.toast.show({ message: `${message}: ${errorMessage(cause)}`, variant: "error" })
  }

  async function pick(models: ModelInfo[]) {
    const current = service.settings().model
    const currentKey = current && modelKey(current)
    let focus = currentKey
    while (true) {
      let toggled = false
      const key = await context.ui.dialog.select({
        title: "Select model",
        placeholder: "Search models",
        current: focus,
        options: modelOptions(models, service.recent(), service.favorites()).map((option) => ({
          ...option,
          footer:
            [option.footer, option.value === currentKey && focus !== currentKey ? "current" : undefined]
              .filter(Boolean)
              .join(" ") || undefined,
        })),
        actions: [
          {
            bind: "ctrl+f",
            title: "Favorites",
            selection: "required",
            onTrigger(value) {
              toggled = true
              focus = value
              const model = models.find((item) => modelKey(item) === value)!
              // The options are static: closing the dialog settles select(), and the loop shows it again.
              void service
                .toggleFavorite({ providerID: model.providerID, id: model.id })
                .catch((cause) => toast("Not saved", cause))
                .then(() => context.ui.dialog.clear())
            },
          },
        ],
      })
      if (toggled) continue
      const model = models.find((item) => modelKey(item) === key)
      if (!model) return
      const ref: ModelRef = { providerID: model.providerID, id: model.id }
      const freeOnly = isFree(model)
      if (!model.variants.length) return { model: ref, freeOnly }
      const preferred =
        current && modelKey(current) === modelKey(model)
          ? current.variant
          : freeOnly
            ? freeCandidates(models, current).find((item) => modelKey(item) === modelKey(model))?.variant
            : undefined
      const variant = await context.ui.dialog.select({
        title: `Select variant · ${model.name}`,
        current: preferred ?? "default",
        options: ["default", ...model.variants.map((item) => item.id).filter((id) => id !== "default")].map((id) => ({
          title: id,
          value: id,
        })),
      })
      if (variant === undefined) {
        focus = key
        continue
      }
      if (variant !== "default") ref.variant = variant
      return { model: ref, freeOnly }
    }
  }

  return { open, loading }
}

function modelOptions(models: ModelInfo[], recent: ModelRef[], favorites: ModelRef[]) {
  const used = new Set<string>()
  const add = (model: ModelInfo | undefined, category: string) => {
    if (!model || used.has(modelKey(model))) return []
    used.add(modelKey(model))
    return [
      {
        title: model.name,
        value: modelKey(model),
        description: model.providerID,
        footer: isFree(model) ? "Free" : undefined,
        category,
      },
    ]
  }
  const find = (ref: ModelRef) => models.find((model) => modelKey(model) === modelKey(ref))
  return [
    ...favorites.flatMap((ref) => add(find(ref), "Favorites")),
    ...recent.flatMap((ref) => add(find(ref), "Recent")),
    ...models
      .toSorted(
        (a, b) =>
          Number(b.providerID === "opencode-go") - Number(a.providerID === "opencode-go") ||
          Number(b.providerID === "opencode") - Number(a.providerID === "opencode") ||
          a.providerID.localeCompare(b.providerID) ||
          Number(isFree(b)) - Number(isFree(a)),
      )
      .flatMap((model) => add(model, model.providerID === "opencode" && isFree(model) ? "Free" : model.providerID)),
  ]
}
