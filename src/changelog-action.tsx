// Shared theme and mouse handling for changelog links and selectable rows.
import { usePlugin } from "@opencode/plugin/tui"
import type { MouseEvent, TextRenderable } from "@opentui/core"
import type { ParentProps } from "solid-js"

export function Action(
  props: ParentProps<{
    run: (event: MouseEvent) => void
    focused?: boolean
    muted?: boolean
    secondary?: boolean
    wrap?: "char" | "none"
    anchor?: (node: TextRenderable) => void
  }>,
) {
  const { text, background } = usePlugin().theme.surface("dialog")
  const fg = () =>
    props.focused === undefined
      ? props.secondary
        ? text.action.secondary.base
        : text.action.primary.base
      : props.focused
        ? text.action.primary.focused
        : props.muted
          ? text.muted
          : text.base
  return (
    <text
      selectable={false}
      ref={props.anchor}
      wrapMode={props.wrap}
      fg={fg()}
      onMouseUp={props.run}
      bg={props.focused === undefined ? undefined : props.focused ? background.action.primary.focused : background.base}
    >
      {props.children}
    </text>
  )
}
