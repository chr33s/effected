import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { isActivePhase } from "../domain/drag.ts"
import type { FeedbackMode, Phase, Rect } from "../domain/schema.ts"
import { defaultDropAnimation } from "../domain/strategies.ts"
import type { DropAnimationConfig } from "../domain/strategies.ts"

export interface RenderDragOverlayArgs<Msg> {
  readonly h: Html.H<Msg>
  readonly key: string
  readonly phase: Phase
  readonly pointer: boolean
  readonly x: number
  readonly y: number
  readonly sourceRect: Rect | null
  readonly classPrefix: string
  readonly feedback: FeedbackMode
  readonly dropAnimation?: DropAnimationConfig | undefined
  readonly portal?: boolean | undefined
  readonly badgeCount?: number | undefined
  readonly content: View.Content<Msg> | ReadonlyArray<View.Content<Msg>>
}

/**
 * Shared floating overlay renderer used by `Sortable`, `DndContext`,
 * `SortableContainers`, and `SortableTree`.
 */
export function renderDragOverlay<Msg>(args: RenderDragOverlayArgs<Msg>) {
  const {
    h,
    key,
    phase,
    pointer,
    x,
    y,
    sourceRect,
    classPrefix,
    feedback,
    dropAnimation,
    portal,
    badgeCount,
    content
  } = args

  if (feedback === "none" || feedback === "move" || !isActivePhase(phase) || sourceRect === null) {
    return undefined
  }

  const easingEnabled = (phase !== "dragging" || !pointer) && dropAnimation?.disabled !== true
  const durationMs = dropAnimation?.duration ?? defaultDropAnimation.duration
  const easingFn = dropAnimation?.easing ?? defaultDropAnimation.easing

  let node = h.div
    .key(key)
    .class(
      `${classPrefix}-item`,
      `${classPrefix}-overlay`,
      easingEnabled && `${classPrefix}-easing`,
      pointer && phase === "dragging" && `${classPrefix}-tracking`,
      portal === true && `${classPrefix}-portal`
    )
    .attr("aria-hidden", "true")
    .attr("data-overlay", "true")
    .attr("data-phase", phase)
    .attr("data-feedback", feedback)
    .style({
      top: `${sourceRect.top}px`,
      left: `${sourceRect.left}px`,
      width: `${sourceRect.width}px`,
      height: `${sourceRect.height}px`,
      "--dnd-translate": `${x}px ${y}px`,
      "--dnd-duration": `${durationMs}ms`,
      "--dnd-ease": easingFn
    })

  if (portal === true) {
    node = node.popover("manual", true)
  }

  const badge =
    badgeCount !== undefined && badgeCount > 1
      ? h.span.class(`${classPrefix}-badge`).attr("data-badge", "true").children(String(badgeCount))
      : undefined

  return node.children(content, badge)
}
