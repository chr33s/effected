import { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { ListNavigation } from "effect/ui/kit"
import { Predicate, Schema } from "effect"
import type { Phase } from "../domain/schema.ts"

/**
 * An element builder a keyed part accepts: one the part can key before it
 * decorates it, as a part itself can't set a key.
 */
export type Keyed = View.PartTarget<string> & {
  readonly key: (key: string) => View.PartTarget<string>
}

type Builder<Msg> = View.ContainerBuilder<Msg>

/** CSS declarations a part writes, by property name. `undefined` and `""` are skipped. */
export type OwnStyle = Readonly<Record<string, string | undefined>>

const cssName = (name: string): string =>
  name.startsWith("--") ? name : name.replaceAll(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)

const cssText = (style: OwnStyle): string =>
  Object.entries(style)
    .flatMap(([name, value]) =>
      value === undefined || value === "" ? [] : [`${cssName(name)}:${value}`]
    )
    .join(";")

/**
 * Adds a part's inline style after the consumer's, so the part's own
 * declarations win and the consumer's others stay.
 */
export const withOwnStyle = <Msg>(builder: Builder<Msg>, style: OwnStyle): Builder<Msg> => {
  const own = cssText(style)
  if (own === "") {
    return builder
  }
  return builder.forward((node) => {
    const consumer = node.elementAttrs["style"]
    return node.attr(
      "style",
      consumer === undefined || consumer.trim() === ""
        ? own
        : `${consumer.replace(/;\s*$/, "")};${own}`
    )
  })
}

/**
 * Wraps a part that takes an id so it takes `{ element, id }` and keys the
 * element with `id` first, as kit `SortableList`'s `item` does: rows keep
 * their DOM nodes when the order changes.
 */
export const keyedById = <R>(part: View.Part<string, [id: string], R>) =>
  View.wrapPart(
    part,
    <B extends Keyed>({
      element,
      id
    }: {
      readonly element: B
      readonly id: string
    }): ReturnType<B["attr"]> =>
      // oxlint-disable-next-line typescript/no-unsafe-return -- `PartTarget` types `attr` as returning `any`; a part returns the builder it was given
      part(element.key(id), id)
  )

export const keyedAs = <R>(part: View.Part<string, [], R>, key: string) =>
  View.wrapPart(part, <B extends Keyed>(element: B): ReturnType<B["attr"]> =>
    // oxlint-disable-next-line typescript/no-unsafe-return -- `PartTarget` types `attr` as returning `any`; a part returns the builder it was given
    part(element.key(key))
  )

/** `"true"` when `on`, otherwise absent. */
export const flag = (on: boolean): string | undefined => (on ? "true" : undefined)

export const classes = (
  ...tokens: ReadonlyArray<string | false | undefined>
): string | undefined => {
  const kept = tokens.filter(Predicate.isString).filter((token) => token !== "")
  return kept.length === 0 ? undefined : kept.join(" ")
}

/** A `pointerdown` that captures its pointer, so the rest of the press follows the element. */
export const capturePointer: Html.PointerDownOptions = { capturePointer: true }

export const preventDefault: View.EventOptions = { preventDefault: true }

/**
 * Guards for the payload fields an untyped part reads: a part that takes any
 * element gets each payload as `unknown`.
 */
export const isPointerPayload = Schema.is(
  Schema.Struct({
    x: Schema.Finite,
    y: Schema.Finite,
    button: Schema.Finite,
    pointerType: Schema.String
  })
)
export const isKeyPayload = Schema.is(
  Schema.Struct({
    key: Schema.String,
    alt: Schema.Boolean,
    ctrl: Schema.Boolean,
    meta: Schema.Boolean,
    shift: Schema.Boolean,
    composing: Schema.Boolean
  })
)
export const isScrollPayload = Schema.is(Schema.Struct({ top: Schema.Finite, left: Schema.Finite }))

/**
 * Looks entries up by id, failing the render for an id the props don't have
 * or have twice, as kit parts do.
 */
export const lookup = <A extends { readonly id: string }>(
  component: string,
  entries: ReadonlyArray<A>
) => {
  const byId = new Map(entries.map((entry, index) => [entry.id, { entry, index }]))
  if (byId.size !== entries.length) {
    const duplicate = entries.find((entry, at) => byId.get(entry.id)?.index !== at)
    throw new Error(`${component}: two entries have the id ${JSON.stringify(duplicate?.id)}`)
  }
  return (id: string): { readonly entry: A; readonly index: number } => {
    const found = byId.get(id)
    if (found === undefined) {
      throw new Error(`${component}: no entry with the id ${JSON.stringify(id)}`)
    }
    return found
  }
}

/** An unmodified arrow key, `Home` or `End`. */
export const isNavigationKey = (event: ListNavigation.KeyEvent): boolean =>
  ListNavigation.isKey(event, "vertical") || ListNavigation.isKey(event, "horizontal")

/** The messages a draggable element sends. */
export interface GestureMessages<Msg> {
  readonly pressed: (press: {
    readonly x: number
    readonly y: number
    readonly pointerType: string
  }) => Msg
  readonly moved: (x: number, y: number) => Msg
  readonly released: () => Msg
  readonly cancelled: () => Msg
  readonly key: (key: string) => Msg
}

export interface GestureOptions {
  readonly phase: Phase
  readonly pointer: boolean
  readonly disabled: boolean
  /** Whether this element is the one a keyboard drag is moving. */
  readonly keyboardDragging: boolean
  /** Whether a key moves a keyboard drag. `isNavigationKey` by default. */
  readonly navigates?: ((event: ListNavigation.KeyEvent) => boolean) | undefined
}

/**
 * Adds a draggable element's pointer and keyboard handlers: a press starts a
 * drag, the captured pointer moves and releases it, and Space, Enter, Escape
 * and the navigation keys drive a keyboard drag.
 */
export const withDragHandlers = <
  Msg,
  // oxlint-disable-next-line typescript/no-explicit-any -- any element's builder, whatever its handlers
  B extends View.ContainerBuilder<Msg, any, any, any, any>
>(
  builder: B,
  options: GestureOptions,
  messages: GestureMessages<NoInfer<Msg>>
): B => {
  const { disabled, keyboardDragging, phase, pointer } = options
  const navigates = options.navigates ?? isNavigationKey
  const tracking = pointer && (phase === "pressed" || phase === "dragging")
  return builder
    .on(
      "pointerdown",
      (payload: unknown) =>
        isPointerPayload(payload) && !disabled && phase === "idle" && payload.button === 0
          ? messages.pressed({
              x: payload.x,
              y: payload.y,
              pointerType: payload.pointerType === "" ? "mouse" : payload.pointerType
            })
          : undefined,
      capturePointer
    )
    .on("pointermove", (payload: unknown) =>
      isPointerPayload(payload) && tracking ? messages.moved(payload.x, payload.y) : undefined
    )
    .on("pointerup", () => (tracking ? messages.released() : undefined))
    .on("pointercancel", () =>
      phase !== "idle" && phase !== "restoring" ? messages.cancelled() : undefined
    )
    .on(
      "keydown",
      (payload: unknown) => {
        if (!isKeyPayload(payload) || payload.composing) {
          return undefined
        }
        const { alt, ctrl, key, meta, shift } = payload
        const unmodified = !alt && !ctrl && !meta && !shift
        return (unmodified &&
          (key === " " || key === "Enter") &&
          ((!disabled && phase === "idle") || keyboardDragging)) ||
          (key === "Escape" && phase !== "idle") ||
          (keyboardDragging && navigates(payload))
          ? messages.key(key)
          : undefined
      },
      preventDefault
    )
}
