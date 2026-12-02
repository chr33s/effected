import { Command, Renderer, Subscription } from "@effect/ui"
import { HtmlSubscription } from "@effect/ui/html"
import type { Html } from "@effect/ui/html"
import { Effect, Option, Schema, Stream } from "effect"
import type { Phase, Slot } from "../domain/schema.ts"
import type { SensorDescriptor } from "../domain/sensors.ts"

export const prefersReducedMotion = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches

export const toSlot = (rect: Option.Option<Html.Rect>): Slot | null =>
  Option.getOrNull(
    Option.map(rect, ({ top, left, width, height }) => ({ top, left, width, height }))
  )

const isScrollableElement = (node: unknown): node is globalThis.Element =>
  typeof node === "object" &&
  node !== null &&
  "scrollLeft" in node &&
  "scrollTop" in node &&
  typeof node.scrollLeft === "number" &&
  typeof node.scrollTop === "number"

/** Command that scrolls the element targeted by `ref` to `(left, top)`. */
export const ScrollTo = Command.make(
  "Dnd.scrollTo",
  {
    args: {
      ref: Renderer.Ref,
      left: Schema.Number,
      top: Schema.Number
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
          if (Option.isSome(element) && isScrollableElement(element.value)) {
            element.value.scrollLeft = left
            element.value.scrollTop = top
          }
          return { found: Option.isSome(element) }
        })
    )
)

/** Issues `ScrollTo` for `ref` and maps `{ found }` to a component message. */
export const scrollTo = <N extends globalThis.Element, Msg>(
  ref: Renderer.Ref<N>,
  left: number,
  top: number,
  f: (result: { readonly found: boolean }) => Msg
) => Command.map(ScrollTo.make({ ref, left, top }), f)

export function defaultItemContent<Msg>(
  h: Html.H<Msg>,
  item: { readonly label: string; readonly description?: string | undefined },
  classPrefix: string
) {
  const label = h.span.class(`${classPrefix}-label`).children(item.label)
  if (item.description !== undefined && item.description !== "") {
    return [label, h.span.class(`${classPrefix}-description`).children(item.description)]
  }
  return label
}

export interface CommonDragSubArgs<M1, M2, M3 = never> {
  readonly phase: Phase
  readonly epoch: number
  readonly sensor: string
  readonly sensors?: ReadonlyArray<SensorDescriptor> | undefined
  readonly delayKeyPrefix?: string | undefined
  readonly onMotion: (reduce: boolean) => M1
  readonly onDelay?: ((epoch: number) => M3) | undefined
  readonly onCancel: () => M2
}

export function commonDragSubscriptions<M1, M2, M3 = never>(
  args: CommonDragSubArgs<M1, M2, M3>
): ReadonlyArray<Subscription.Subscription<M1 | M2 | M3> | false> {
  const matched = args.sensors?.find((s) => s.type === args.sensor)
  const delayMs =
    matched?.activationConstraint !== undefined && "delay" in matched.activationConstraint
      ? matched.activationConstraint.delay
      : undefined
  const onDelay = args.onDelay

  return [
    HtmlSubscription.onMediaQuery("(prefers-reduced-motion: reduce)", args.onMotion),
    args.phase === "pressed" &&
      delayMs !== undefined &&
      onDelay !== undefined &&
      Subscription.make(args.delayKeyPrefix ?? "dnd-delay", [args.epoch, delayMs], () =>
        Stream.fromEffect(Effect.sleep(`${delayMs} millis`).pipe(Effect.as(onDelay(args.epoch))))
      ),
    args.phase !== "idle" &&
      HtmlSubscription.onDocument(
        "keydown",
        ({ key }) => (key === "Escape" ? args.onCancel() : undefined),
        { preventDefault: true }
      ),
    args.phase !== "idle" && HtmlSubscription.onDocument("pointercancel", args.onCancel)
  ]
}
