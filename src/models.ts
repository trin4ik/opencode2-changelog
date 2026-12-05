// Model inventory and conservative eligibility checks for the changelog's free-model picker.
import type { OpenCodeClient, ModelInfo } from "@opencode/client"

export type ModelRef = { providerID: string; id: string; variant?: string }
const usable = (model: ModelInfo) =>
  model.enabled && model.status !== "deprecated" && model.capabilities.output.includes("text")

/** Directory of the open TUI window; undefined falls back to the server's default location. */
export type Where = () => string | undefined

// @note Without a location the server uses its own start directory. When that location is idle-evicted, the request
// boots it and is answered before its plugins load providers: `generate` then fails with "Model not found" (404).
// Requests therefore go to the window's already-running location (`x-opencode-directory`, OpenCode 2.4.4
// packages/server/src/location.ts `requestRef`).
export function at(signal: AbortSignal, where?: Where) {
  const directory = where?.()
  return directory ? { signal, headers: { "x-opencode-directory": encodeURIComponent(directory) } } : { signal }
}

export async function loadModels(
  client: Pick<OpenCodeClient, "model">,
  signal: AbortSignal,
  where?: Where,
): Promise<ModelInfo[]> {
  return (await client.model.list(undefined, at(signal, where))).data.filter(usable)
}

export function isFree(model: ModelInfo): boolean {
  return (
    model.providerID === "opencode" &&
    model.id.endsWith("-free") &&
    usable(model) &&
    model.cost.length > 0 &&
    model.cost.every((tier) => tier.input === 0 && tier.output === 0 && tier.cache.read === 0 && tier.cache.write === 0)
  )
}

const PREFERRED_FREE_IDS = ["glm-5.3-flash-free", "deepseek-v4.1-flash-free"]

/** Missing entries and stale *-free routes may rotate; an explicitly chosen paid model must not be silently replaced. */
export function assertFreeSelection(models: ModelInfo[], selected?: ModelRef) {
  if (
    selected &&
    !(selected.providerID === "opencode" && selected.id.endsWith("-free")) &&
    models.some((model) => model.providerID === selected.providerID && model.id === selected.id && !isFree(model))
  )
    throw new Error("The selected model is not free, but free-only mode is on")
}

export function freeCandidates(models: ModelInfo[], preferred?: ModelRef): ModelRef[] {
  const matches = (model: ModelInfo) => preferred?.providerID === model.providerID && preferred.id === model.id
  const rank = (model: ModelInfo) => {
    if (matches(model)) return -1
    const index = PREFERRED_FREE_IDS.indexOf(model.id)
    return index < 0 ? PREFERRED_FREE_IDS.length : index
  }
  return models
    .filter(isFree)
    .sort(
      (left, right) =>
        rank(left) - rank(right) || left.id.localeCompare(right.id) || left.providerID.localeCompare(right.providerID),
    )
    .map((model) => {
      const result: ModelRef = { providerID: model.providerID, id: model.id }
      if (matches(model) && preferred?.variant === undefined) return result
      const variant =
        (matches(model) && model.variants.find((item) => item.id === preferred?.variant)?.id) ||
        model.variants.find((item) => item.id === "low")?.id
      return variant ? { ...result, variant } : result
    })
}

export function modelKey(model: ModelRef): string {
  return `${model.providerID}/${model.id}`
}

export function errorMessage(error: unknown, depth = 0): string {
  if (depth > 4) return ""
  if (typeof error === "string") return error
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null) {
    const value = error as { message?: unknown; cause?: unknown; data?: unknown }
    const parts = [value.message, value.data, value.cause].map((item) => errorMessage(item, depth + 1)).filter(Boolean)
    return parts.join(" ")
  }
  return ""
}

export function canRotateFree(error: unknown): boolean {
  const message = errorMessage(error)
  if (
    !message ||
    /free tier can only be used from within opencode|free models work in opencode|free usage limit reached/i.test(
      message,
    )
  )
    return false
  if (
    /rate limit|too many requests|abort(?:ed|error)?|cancel(?:led|ed)?|unauthori[sz]ed|forbidden|\b(?:401|403|429)\b|\b(?:network|fetch|timeout|timed out|temporar(?:y|ily)|overload)\b/i.test(
      message,
    )
  ) {
    return false
  }
  return /(?:model|provider)[^\n]{0,100}(?:not found|unavailable|disabled|unsupported|no longer available)|(?:free|quota|usage)[^\n]{0,100}(?:limit|exhausted|expired|depleted|unavailable|ended)|no longer free|(?:limit|quota)[^\n]{0,100}(?:free|model|provider)/i.test(
    message,
  )
}
