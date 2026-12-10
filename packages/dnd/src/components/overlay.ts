import type { View } from "effect/ui"
import type { DragSession, FeedbackMode, Rect } from "../domain/schema.ts"
import { defaultDropAnimation } from "../domain/strategies.ts"
import type { DropAnimationConfig } from "../domain/strategies.ts"
import { classes, withOwnStyle } from "./parts.ts"

export interface OverlayArgs {
  readonly classPrefix: string
  readonly session: Pick<DragSession, "phase" | "pointer" | "x" | "y">
  readonly sourceRect: Rect | null
  readonly feedback: FeedbackMode
  readonly dropAnimation?: DropAnimationConfig | undefined
  readonly portal: boolean
}

/**
 * Decorates the floating copy of a dragged element, shared by every
 * component's `overlay` part: it sits on the source box, follows the drag
 * through `--dnd-translate`, and eases while dropping or restoring.
 */
export const overlayAttributes = <Msg>(
  builder: View.ContainerBuilder<Msg>,
  { classPrefix, dropAnimation, feedback, portal, session, sourceRect }: OverlayArgs
): View.ContainerBuilder<Msg> => {
  const easing =
    (session.phase !== "dragging" || !session.pointer) && dropAnimation?.disabled !== true
  const own = builder.attrs({
    class: classes(
      `${classPrefix}-item`,
      `${classPrefix}-overlay`,
      easing && `${classPrefix}-easing`,
      session.pointer && session.phase === "dragging" && `${classPrefix}-tracking`,
      portal && `${classPrefix}-portal`
    ),
    "aria-hidden": "true",
    "data-overlay": "true",
    "data-phase": session.phase,
    "data-feedback": feedback,
    popover: portal ? "manual" : undefined
  })
  return withOwnStyle(portal ? own.prop("popoverOpen", true) : own, {
    top: sourceRect === null ? undefined : `${sourceRect.top}px`,
    left: sourceRect === null ? undefined : `${sourceRect.left}px`,
    width: sourceRect === null ? undefined : `${sourceRect.width}px`,
    height: sourceRect === null ? undefined : `${sourceRect.height}px`,
    "--dnd-translate": `${session.x}px ${session.y}px`,
    "--dnd-duration": `${dropAnimation?.duration ?? defaultDropAnimation.duration}ms`,
    "--dnd-ease": dropAnimation?.easing ?? defaultDropAnimation.easing
  })
}
