import { Command, Renderer, Subscription } from "effect/ui"
import { HtmlCommand, HtmlSubscription } from "effect/ui/html"
import type { Html } from "effect/ui/html"
import { Effect, Option, Predicate, Schema, Stream } from "effect"
import type { Phase, Slot } from "../domain/schema.ts"
import type { SensorDescriptor } from "../domain/sensors.ts"

export const toSlot = (rect: Option.Option<Html.Rect>): Slot | null =>
  Option.getOrNull(
    Option.map(rect, ({ top, left, width, height }) => ({ top, left, width, height }))
  )

const isScrollable = Predicate.compose(
  Predicate.and(Predicate.hasProperty("scrollLeft"), Predicate.hasProperty("scrollTop")),
  Predicate.Struct({ scrollLeft: Predicate.isNumber, scrollTop: Predicate.isNumber })
)

/** Command that scrolls the element targeted by `ref` to `(left, top)`. */
export const ScrollTo = Command.make(
  "Dnd.scrollTo",
  {
    args: {
      ref: Renderer.Ref,
      left: Schema.Finite,
      top: Schema.Finite
    }
  },
  ({ left, ref, top }) =>
    Effect.flatMap(
      Renderer.Refs.use((refs) => {
        const lookup: (r: Renderer.Ref<unknown>) => Effect.Effect<Option.Option<unknown>> =
          refs.lookup
        return lookup(ref)
      }),
      (element) =>
        Effect.sync(() => {
          if (Option.isSome(element) && isScrollable(element.value)) {
            Object.assign(element.value, { scrollLeft: left, scrollTop: top })
          }
          return { found: Option.isSome(element) }
        })
    )
)

/** Measures the element behind `ref` and sends `f`'s message with its box, or `null`. */
export const measure = <Msg>(ref: Renderer.Ref<unknown>, f: (rect: Slot | null) => Msg) =>
  Command.map(HtmlCommand.Measure.make({ ref }), (rect) => f(toSlot(rect)))

/** Waits for the animations under `ref` to finish, then sends `f`'s message. */
export const waitForAnimations = <Msg>(ref: Renderer.Ref<unknown>, f: () => Msg) =>
  Command.map(HtmlCommand.WaitForAnimations.make({ ref }), f)

/** The delay, in ms, of the activation constraint of the sensor named `sensor`, if any. */
export const activationDelayOf = (
  sensors: ReadonlyArray<SensorDescriptor> | undefined,
  sensor: string
): number | undefined => {
  const constraint = sensors?.find((s) => s.type === sensor)?.activationConstraint
  return constraint !== undefined && "delay" in constraint ? constraint.delay : undefined
}

export interface CommonDragSubArgs<M> {
  readonly phase: Phase
  readonly epoch: number
  readonly sensor: string
  readonly sensors?: ReadonlyArray<SensorDescriptor> | undefined
  readonly delayKey: string
  readonly onMotionPreference: (reduce: boolean) => M
  readonly onActivationDelay: (epoch: number) => M
  readonly onEscape: () => M
  readonly onPointerCancel: () => M
}

/**
 * The Subscriptions every drag component shares: the reduced-motion media
 * query, the activation delay timer while a press is pending, and the
 * page-wide Escape key and `pointercancel` while a drag is in progress.
 */
export function commonDragSubscriptions<M>(
  args: CommonDragSubArgs<M>
): ReadonlyArray<Subscription.Subscription<M> | false> {
  const delayMs = activationDelayOf(args.sensors, args.sensor)
  return [
    HtmlSubscription.onMediaQuery("(prefers-reduced-motion: reduce)", args.onMotionPreference),
    args.phase === "pressed" &&
      delayMs !== undefined &&
      Subscription.make(args.delayKey, [args.epoch, delayMs], () =>
        Stream.fromEffect(
          Effect.sleep(`${delayMs} millis`).pipe(Effect.as(args.onActivationDelay(args.epoch)))
        )
      ),
    args.phase !== "idle" &&
      HtmlSubscription.onDocument(
        "keydown",
        ({ key }) => (key === "Escape" ? args.onEscape() : undefined),
        { preventDefault: true }
      ),
    args.phase !== "idle" && HtmlSubscription.onDocument("pointercancel", args.onPointerCancel)
  ]
}

/** Whether the active entry left `entries` under a session that isn't idle. */
export const lostActive = (
  phase: Phase,
  activeId: string | null,
  entries: ReadonlyArray<{ readonly id: string }>
): boolean => phase !== "idle" && (activeId === null || !entries.some((e) => e.id === activeId))

/**
 * Sends `message` once, so `update` can end a session whose props changed
 * under it. Include it only while the session is outdated.
 */
export const changedPropsSubscription = <M>(message: M): Subscription.Subscription<M> =>
  Subscription.make("changedProps", Stream.make(message))
