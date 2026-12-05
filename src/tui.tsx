// CLI-only changelog browser. Source notes are cached durably; network access starts only on user open.
import { Plugin, PluginContextProvider, usePlugin } from "@opencode/plugin/tui"
import { createResource, onCleanup, onMount, Show } from "solid-js"
import { Action } from "./changelog-action"
import { ChangelogDialog } from "./changelog-dialog"
import { createChangelogService, type ChangelogService } from "./changelog-service"
import { compareVersions, V2_VERSION } from "./releases"

export default Plugin.define({
  id: "trin4ik.changelog",
  setup(context) {
    const service = createChangelogService(context, (initialVersion) => {
      context.ui.dialog.show(() => (
        <PluginContextProvider value={context}>
          <ChangelogLoader service={service} initialVersion={initialVersion} />
        </PluginContextProvider>
      ))
    })
    context.ui.slot({ append: "app", render: () => <Commands context={context} service={service} /> })
    return service.dispose
  },
})

function Commands(props: { context: Plugin.Context; service: ChangelogService }) {
  openOnUpdate(props.context, props.service)
  props.context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "trin4ik.changelog.open",
        title: "Changelog — release history",
        group: "Changelog",
        palette: true,
        slash: { name: "changelog", arguments: true },
        run(input) {
          const requested = input?.trim().replace(/^v/, "") || undefined
          if (requested && !V2_VERSION.test(requested)) {
            props.context.ui.toast.show({ message: "Enter a V2 version: /changelog 2.1.4", variant: "warning" })
            return
          }
          props.service.open(requested)
        },
      },
    ],
  }))
  return null
}

function openOnUpdate(context: Plugin.Context, service: ChangelogService) {
  const installed = service.installed
  if (context.options.openOnUpdate === false || !installed) return
  const [state, update] = context.storage.store<{ seen?: string }>("launch.v1", { initial: {} })
  const due = (seen?: string) => !!seen && compareVersions(installed, seen) > 0
  onMount(() => {
    if (state.seen && !due(state.seen)) return
    // @note Open after the host's own asynchronous highlights dialog.
    const timer = setTimeout(async () => {
      let show = false
      // Decided inside the locked update, so only one of several TUIs starting together opens it.
      await update((draft) => {
        show = due(draft.seen)
        if (!draft.seen || show) draft.seen = installed
      }).catch(() => {})
      if (show && context.ui.router.current().type === "home") service.open(installed)
    }, 1500)
    onCleanup(() => clearTimeout(timer))
  })
}

function ChangelogLoader(props: { service: ChangelogService; initialVersion?: string }) {
  const context = usePlugin()
  context.ui.dialog.set({ size: "large", centered: true })
  const [opened] = createResource(async () => {
    await props.service.openCaches()
    return props.service.cached() ?? null
  })
  const wanted = [props.initialVersion, props.service.installed]
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const [loaded, { refetch }] = createResource(
    () => opened.state === "ready",
    () => {
      const cached = opened() ?? undefined
      if (cached && !props.service.needsRefresh(cached, wanted)) return cached
      return props.service.load(controller.signal, cached, wanted).catch((error) => {
        if (controller.signal.aborted || !cached) throw error
        return { ...cached, failed: true }
      })
    },
  )
  context.keymap.layer(() => ({
    mode: "modal",
    commands: [{ bind: "r", title: "Retry loading", enabled: Boolean(loaded.error), run: () => void refetch() }],
  }))
  const theme = context.theme.surface("dialog")
  return (
    <Show
      when={loaded.error ? undefined : (loaded() ?? opened())}
      fallback={
        <box visible={!opened.loading} paddingX={4} paddingBottom={1} gap={1}>
          <text fg={theme.text.base}>
            <b>Changelog</b>
          </text>
          <Show when={loaded.error} fallback={<text fg={theme.text.muted}>Loading release history…</text>}>
            <text fg={theme.text.feedback.error.base} wrapMode="word">
              {String(loaded.error instanceof Error ? loaded.error.message : loaded.error)}
            </text>
            <Action run={() => void refetch()}>r · Retry</Action>
          </Show>
          <Action secondary run={() => context.ui.dialog.clear()}>
            esc · close
          </Action>
        </box>
      }
    >
      {(items) => (
        <ChangelogDialog
          service={props.service}
          releases={items().releases}
          latest={items().latest}
          refreshing={Boolean(opened()) && loaded.loading}
          refreshFailed={items().failed}
          initialVersion={props.initialVersion}
        />
      )}
    </Show>
  )
}
