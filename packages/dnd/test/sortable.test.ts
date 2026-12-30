import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Layer, Option, Predicate, Schema } from "effect"
import type { Scope } from "effect"
import { TestClock } from "effect/testing"
import { UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlPlay, HtmlScene } from "effect/ui/html/testing"
import { DirectionProvider } from "effect/ui/kit"
import { Locator, Story, TestHost } from "effect/ui/testing"
import {
  DndItemSchema,
  ScrollTo,
  Sortable,
  SortableAnnouncement,
  SortableEvents,
  SortableMessage,
  TouchSensor,
  createSortable,
  defaultScreenReaderInstructions,
  idleDrag,
  reorderMultiple
} from "../src/index.ts"
import type { SortableComponent, SortableItem, SortableParts, SortableProps } from "../src/index.ts"

const sampleItems: ReadonlyArray<SortableItem> = [
  { id: "alpha", label: "Alpha", description: "First item" },
  { id: "beta", label: "Beta", description: "Second item" },
  { id: "gamma", label: "Gamma" }
]

const rect = (top: number, left: number, width: number, height: number) => ({
  top,
  left,
  width,
  height,
  x: left,
  y: top,
  right: left + width,
  bottom: top + height
})

const sampleRects = [rect(0, 10, 240, 48), rect(56, 10, 240, 72), rect(136, 10, 240, 48)] as const

const pointer = (x: number, y: number, pointerType: "mouse" | "touch" = "mouse") => ({
  pointerId: 1,
  pointerType,
  button: 0,
  buttons: 1,
  x,
  y,
  shift: false,
  ctrl: false,
  alt: false,
  meta: false
})

const byId = (id: string) => Locator.attr("data-id", id)
const overlayLocator = Locator.attr("data-overlay", "true")
const rootLocator = Locator.attr("data-axis")

/** How a consumer might phrase the status, in its own language. */
const phrase = (
  announcement: SortableAnnouncement | undefined,
  label: (id: string) => string
): string =>
  announcement === undefined
    ? ""
    : SortableAnnouncement.match(announcement, {
        PickedUp: ({ count, id, position }) =>
          `Picked up ${label(id)}. Position ${position} of ${count}.`,
        Moved: ({ count, id, position }) =>
          `${label(id)} moved to position ${position} of ${count}.`,
        Dropped: ({ count, id, position }) =>
          `Dropped ${label(id)} at position ${position} of ${count}.`,
        Cancelled: ({ count, id, position }) =>
          `Cancelled dragging ${label(id)}. Returned to position ${position} of ${count}.`
      })

/** A consumer's closure: the parts applied to its own markup. */
const draw = <Msg>(sortable: SortableParts, h: Html.H<Msg>, handle = false) => {
  const label = (id: string) => sortable.visible.find((item) => item.id === id)?.label ?? id
  return sortable.root(h.div).children(
    sortable.list(h.ul.attr("aria-label", "Tasks")).children(
      sortable.visible.map((item) =>
        sortable
          .item({ element: h.li, id: item.id })
          .children(
            handle &&
              sortable
                .handle({ element: h.button, id: item.id })
                .attr("aria-label", `Drag ${item.label}`)
                .children("⋮⋮"),
            h.span.children(item.label),
            item.description !== undefined && h.span.children(item.description)
          )
      ),
      sortable.overlayVisible &&
        sortable.active !== undefined &&
        sortable
          .overlay(h.div)
          .children(
            sortable.active.label,
            sortable.count > 1 && sortable.badge(h.span).children(String(sortable.count))
          )
    ),
    sortable.description(h.div).children(defaultScreenReaderInstructions),
    sortable.status(h.div).children(phrase(sortable.announcement, label))
  )
}

const scene = (component: SortableComponent, props: SortableProps, handle = false) =>
  HtmlScene.make(component, props, {
    elements: Html,
    view: (sortable, h) => draw(sortable, h, handle)
  })

// A parent that owns the order and applies `Reordered`.
const TaskListMessage = UiSchema.TaggedEnum({
  ReorderedTasks: {
    from: Schema.Finite,
    to: Schema.Finite,
    indices: Schema.Array(Schema.Finite)
  }
})

const makeTaskList = (component: SortableComponent) =>
  Html.component({
    name: "TaskList",
    model: Schema.Struct({ tasks: Schema.Array(DndItemSchema) }),
    message: TaskListMessage
  }).make({
    init: () => ({ tasks: sampleItems }),
    update: {
      ReorderedTasks: ($, { from, indices, to }) =>
        $.evolve({ tasks: (tasks) => reorderMultiple(tasks, indices, from, to) })
    },
    view: (h, model) =>
      component(h, {
        props: { items: model.tasks },
        onEmit: (event) =>
          Predicate.isTagged(event, "Reordered")
            ? TaskListMessage.ReorderedTasks({
                from: event.from,
                to: event.to,
                indices: event.indices
              })
            : undefined,
        view: (sortable) => draw(sortable, h)
      })
  })

const runPlay = <A, E>(effect: Effect.Effect<A, E, TestHost.TestHost | Scope.Scope>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer().pipe(Layer.provideMerge(TestHost.layer()))),
    Effect.runPromise
  )

describe("Sortable component", () => {
  it("applies item, list, description and status parts to the consumer's markup", () => {
    Effect.gen(function* () {
      const s = yield* scene(Sortable, { items: sampleItems })

      s.expect(HtmlLocator.role("list", { name: "Tasks" })).toExist()
      s.expect(byId("alpha")).toHaveText("AlphaFirst item")
      s.expect(byId("alpha")).toHaveAttribute("aria-roledescription", "sortable")
      s.expect(byId("alpha")).toHaveAttribute("tabindex", "0")
      s.expect(byId("gamma")).toHaveText("Gamma")
      const describedBy = s.get(byId("alpha")).attrs?.["aria-describedby"]
      assert.ok(describedBy !== undefined && describedBy !== "")
      s.expect(Locator.attr("id", describedBy)).toHaveText(defaultScreenReaderInstructions)
      s.expect(HtmlLocator.role("status")).toHaveAttribute("aria-live", "polite")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("asks the parent to reorder after a pointer drag, and leaves the order to it", () => {
    Effect.gen(function* () {
      const s = yield* scene(Sortable, { items: sampleItems })
      const first = byId("alpha")

      s.fire(first, "pointerdown", pointer(20, 20))
        .emitted(SortableEvents.HeldItem({ id: "alpha", index: 0, sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.fire(first, "pointermove", pointer(20, 100))
        .emitted(SortableEvents.StartedDrag({ id: "alpha", index: 0, input: "pointer" }))
        .emitted(SortableEvents.MovedOver({ id: "alpha", from: 0, over: 1 }))

      s.expect(overlayLocator).toHaveAttribute("aria-hidden", "true")
      s.expect(overlayLocator).toHaveText("Alpha")
      s.expect(overlayLocator).toHaveStyle({
        top: "0px",
        left: "10px",
        width: "240px",
        height: "48px",
        "--dnd-translate": "0px 80px"
      })
      s.expect(first).toHaveAttribute("data-placeholder", "true")
      s.expect(rootLocator).toHaveAttribute("data-phase", "dragging")

      s.fire(first, "pointerup", { ...pointer(20, 100), buttons: 0 })
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(SortableEvents.Dropped({ id: "alpha", from: 0, to: 1 }))
        .emitted(SortableEvents.Reordered({ from: 0, to: 1, indices: [0] }))

      s.expect(overlayLocator).toBeAbsent()
      s.expect(HtmlLocator.role("status")).toHaveText("Dropped Alpha at position 2 of 3.")
      // The parent hasn't applied the reorder, so the rows keep its order.
      assert.deepStrictEqual(
        s.all(Locator.attr("data-id")).map((node) => node.attrs?.["data-id"]),
        ["alpha", "beta", "gamma"]
      )
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("reorders via keyboard with Space, ArrowDown, End, and restores focus on drop", () => {
    Effect.gen(function* () {
      const s = yield* scene(Sortable, { items: sampleItems })
      const first = byId("alpha")

      s.keydown(first, " ")
        .emitted(SortableEvents.StartedDrag({ id: "alpha", index: 0, input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.expect(HtmlLocator.role("status")).toHaveText("Picked up Alpha. Position 1 of 3.")

      s.keydown(first, "ArrowDown")
        .emitted(SortableEvents.MovedOver({ id: "alpha", from: 0, over: 1 }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })

      s.keydown(first, "End")
        .emitted(SortableEvents.MovedOver({ id: "alpha", from: 0, over: 2 }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })

      s.keydown(first, " ")
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(SortableEvents.Dropped({ id: "alpha", from: 0, to: 2 }))
        .emitted(SortableEvents.Reordered({ from: 0, to: 2, indices: [0] }))
        .resolve(HtmlCommand.Focus, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("cancels an active drag on Escape without asking for a reorder", () => {
    Effect.gen(function* () {
      const s = yield* scene(Sortable, { items: sampleItems })
      const first = byId("alpha")

      s.keydown(first, " ")
        .emitted(SortableEvents.StartedDrag({ id: "alpha", index: 0, input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.keydown(first, "ArrowDown")
        .emitted(SortableEvents.MovedOver({ id: "alpha", from: 0, over: 1 }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })

      s.keydown(first, "Escape")
        .emitted(SortableEvents.CancelledDrag({ id: "alpha", index: 0 }))
        .resolve(HtmlCommand.WaitForAnimations, { found: true })

      s.expect(overlayLocator).toBeAbsent()
      s.expect(HtmlLocator.role("status")).toHaveText(
        "Cancelled dragging Alpha. Returned to position 1 of 3."
      )
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("supports a horizontal axis, swapped right to left under a DirectionProvider", () => {
    Effect.gen(function* () {
      const s = yield* scene(Sortable, {
        items: sampleItems,
        axis: "horizontal",
        fallbackStride: 100
      })
      s.expect(rootLocator).toHaveAttribute("data-axis", "horizontal")

      const first = byId("alpha")
      s.keydown(first, " ")
        .emitted(SortableEvents.StartedDrag({ id: "alpha", index: 0, input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.none())
        .resolve(HtmlCommand.Measure, Option.none())
        .resolve(HtmlCommand.Measure, Option.none())

      s.keydown(first, "ArrowRight")
        .emitted(SortableEvents.MovedOver({ id: "alpha", from: 0, over: 1 }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })

      s.expect(first).toHaveStyle({ "--dnd-shift": "100px 0" })
      s.expect(byId("beta")).toHaveStyle({ "--dnd-shift": "-100px 0" })

      // Right to left, ArrowLeft moves forward.
      s.shared(DirectionProvider, { direction: "rtl" })
      s.keydown(first, "ArrowLeft")
        .emitted(SortableEvents.MovedOver({ id: "alpha", from: 0, over: 2 }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
      s.keydown(first, "Escape")
        .emitted(SortableEvents.CancelledDrag({ id: "alpha", index: 0 }))
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("prevents dragging when the list or individual item is disabled", () => {
    Effect.gen(function* () {
      const s = yield* scene(Sortable, {
        items: [
          { id: "locked", label: "Locked", disabled: true },
          { id: "open", label: "Open" }
        ]
      })

      const locked = byId("locked")
      s.expect(locked).toHaveAttribute("aria-disabled", "true")
      s.keydown(locked, " ").expectIgnored()
      s.expect(rootLocator).toHaveAttribute("data-phase", "idle")
    }).pipe(Effect.scoped, Effect.runSync)

    Effect.gen(function* () {
      const s = yield* scene(Sortable, { items: sampleItems, disabled: true })
      s.fire(byId("alpha"), "pointerdown", pointer(10, 10)).expectIgnored()
      s.expect(rootLocator).toHaveAttribute("data-phase", "idle")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("supports drag handles, a multi-select batch reorder, feedback modes and new items from the parent", () => {
    Effect.gen(function* () {
      const s = yield* scene(
        Sortable,
        {
          items: sampleItems,
          handle: true,
          selectedIds: ["alpha", "beta"],
          feedback: "clone",
          portalOverlay: true
        },
        true
      )

      // The row itself is not focusable or draggable with `handle: true`.
      s.expect(byId("alpha")).toHaveAttribute("tabindex", false)

      const handle = Locator.inside(byId("alpha"), Locator.attr("data-handle", "true"))
      s.expect(handle).toHaveAttribute("type", "button")
      s.fire(handle, "pointerdown", pointer(10, 10))
        .emitted(SortableEvents.HeldItem({ id: "alpha", index: 0, sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.fire(handle, "pointermove", pointer(10, 160))
        .emitted(SortableEvents.StartedDrag({ id: "alpha", index: 0, input: "pointer" }))
        .emitted(SortableEvents.MovedOver({ id: "alpha", from: 0, over: 2 }))

      s.expect(overlayLocator).toHaveAttribute("popover", "manual")
      s.expect(Locator.attr("data-badge", "true")).toHaveText("2")
      s.expect(byId("alpha")).toHaveAttribute("class", /effected-dnd-clone-source/)

      s.fire(handle, "pointerup", { ...pointer(10, 160), buttons: 0 })
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(SortableEvents.Dropped({ id: "alpha", from: 0, to: 2 }))
        .emitted(SortableEvents.Reordered({ from: 0, to: 2, indices: [0, 1] }))
      assert.deepStrictEqual(
        reorderMultiple(sampleItems, [0, 1], 0, 2).map((item) => item.id),
        ["gamma", "alpha", "beta"]
      )

      // The parent's next items show as they are, with no copy kept inside.
      s.props({ items: [{ id: "delta", label: "Delta" }], handle: true })
      s.expect(byId("delta")).toHaveText("⋮⋮Delta")
      s.props({ items: sampleItems, handle: true })
      s.expect(byId("alpha")).toExist()
      s.expect(byId("delta")).toBeAbsent()

      // A keyboard drop on a handle restores focus to the handle.
      const alphaHandle = Locator.inside(byId("alpha"), Locator.attr("data-handle", "true"))
      s.keydown(alphaHandle, " ")
        .emitted(SortableEvents.StartedDrag({ id: "alpha", index: 0, input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.keydown(alphaHandle, "ArrowDown")
        .emitted(SortableEvents.MovedOver({ id: "alpha", from: 0, over: 1 }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })

      s.keydown(alphaHandle, " ")
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(SortableEvents.Dropped({ id: "alpha", from: 0, to: 1 }))
        .emitted(SortableEvents.Reordered({ from: 0, to: 1, indices: [0] }))
        .resolve(HtmlCommand.Focus, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("ends a drag whose items the parent changed under it", () => {
    Effect.gen(function* () {
      const s = yield* scene(Sortable, { items: sampleItems })

      s.keydown(byId("beta"), " ")
        .emitted(SortableEvents.StartedDrag({ id: "beta", index: 1, input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      // `alpha` is removed: index 1 is now `gamma`, so the session can't go on.
      s.props({ items: [sampleItems[1]!, sampleItems[2]!] })
      s.expect(rootLocator).toHaveAttribute("data-phase", "idle")
      assert.ok(s.current.subscriptions().includes("changedProps"))
      s.subscription("changedProps", SortableMessage.ChangedProps()).emitted(
        SortableEvents.CancelledDrag({ id: "beta", index: 1 })
      )
      assert.ok(!s.current.subscriptions().includes("changedProps"))
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("supports feedback: move in-place dragging and auto-scroll DOM commands", () => {
    Effect.gen(function* () {
      const s = yield* scene(Sortable, { items: sampleItems, feedback: "move", autoScroll: true })

      const first = byId("alpha")
      s.fire(first, "pointerdown", pointer(20, 20))
        .emitted(SortableEvents.HeldItem({ id: "alpha", index: 0, sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 260, 120)))

      s.fire(first, "pointermove", pointer(20, 110))
        .emitted(SortableEvents.StartedDrag({ id: "alpha", index: 0, input: "pointer" }))
        .emitted(SortableEvents.MovedOver({ id: "alpha", from: 0, over: 1 }))

      s.expect(overlayLocator).toBeAbsent()
      s.expect(first).toHaveAttribute("class", /effected-dnd-moving-item/)
      s.expect(first).toHaveStyle({ "--dnd-shift": "0px 90px" })

      // An animation frame near the bottom edge scrolls the list.
      s.frame(16).resolve(ScrollTo, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("supports 2D grid sorting, onBeforeDragStart cancellation, and virtualization", () => {
    const Guarded = createSortable({
      name: "Guarded",
      onBeforeDragStart: ({ index }) => index !== 0
    })

    Effect.gen(function* () {
      const s = yield* scene(Guarded, { items: sampleItems, axis: "both" })
      s.fire(byId("alpha"), "pointerdown", pointer(10, 10)).emitted(
        SortableEvents.AbortedDrag({ id: "alpha", index: 0, reason: "beforeDragStart" })
      )
      s.expect(rootLocator).toHaveAttribute("data-axis", "both")
    }).pipe(Effect.scoped, Effect.runSync)

    // A virtualized list renders only the visible slice and overscan, and still drags.
    const manyItems: ReadonlyArray<SortableItem> = Array.from({ length: 50 }, (_, i) => ({
      id: `row-${i}`,
      label: `Row ${i}`
    }))
    Effect.gen(function* () {
      const s = yield* scene(Sortable, {
        items: manyItems,
        virtualItemHeight: 40,
        virtualViewportHeight: 120,
        virtualOverscan: 1
      })

      s.expect(Locator.attr("data-virtualized", "true")).toHaveAttribute("data-virtual-end", "4")
      s.expect(Locator.attr("data-virtualized", "true")).toHaveStyle({ height: "120px" })
      s.expect(byId("row-0")).toExist()
      s.expect(byId("row-20")).toBeAbsent()

      s.fire(byId("row-0"), "pointerdown", pointer(10, 10))
        .emitted(SortableEvents.HeldItem({ id: "row-0", index: 0, sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 200, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(40, 0, 200, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(80, 0, 200, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(120, 0, 200, 40)))

      s.fire(byId("row-0"), "pointermove", pointer(10, 90))
        .emitted(SortableEvents.StartedDrag({ id: "row-0", index: 0, input: "pointer" }))
        .emitted(SortableEvents.MovedOver({ id: "row-0", from: 0, over: 1 }))
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("moves the virtual window as the list scrolls between drags", () => {
    Effect.gen(function* () {
      const s = yield* scene(Sortable, {
        items: Array.from({ length: 20 }, (_, i) => ({ id: `row-${i}`, label: `Row ${i}` })),
        virtualItemHeight: 40,
        virtualViewportHeight: 80,
        virtualOverscan: 0
      })
      const list = Locator.attr("data-virtualized", "true")
      s.expect(list).toHaveAttribute("data-virtual-start", "0")
      s.fire(list, "scroll", { top: 200, left: 0 })
      s.expect(list).toHaveAttribute("data-virtual-start", "5")
      s.expect(byId("row-5")).toExist()
      s.expect(byId("row-0")).toBeAbsent()
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("moves a keyboard drag down a grid with the default sensors", () => {
    const grid = Array.from({ length: 4 }, (_, i) => ({ id: `cell-${i}`, label: `Cell ${i}` }))
    Effect.gen(function* () {
      const s = yield* scene(Sortable, { items: grid, axis: "both" })
      const first = byId("cell-0")
      s.keydown(first, " ")
        .emitted(SortableEvents.StartedDrag({ id: "cell-0", index: 0, input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 100, 100)))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 110, 100, 100)))
        .resolve(HtmlCommand.Measure, Option.some(rect(110, 0, 100, 100)))
        .resolve(HtmlCommand.Measure, Option.some(rect(110, 110, 100, 100)))
      s.keydown(first, "ArrowDown")
        .emitted(SortableEvents.MovedOver({ id: "cell-0", from: 0, over: 2 }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("computes the parts' values from the Model and props", () => {
    const sortable = Story.parts(Sortable, {
      props: {
        items: Array.from({ length: 20 }, (_, i) => ({ id: `row-${i}`, label: `Row ${i}` })),
        virtualItemHeight: 40,
        virtualViewportHeight: 80,
        virtualOverscan: 0
      },
      model: {
        drag: idleDrag,
        activeId: null,
        reduceMotion: false,
        announcement: SortableAnnouncement.Dropped({
          id: "row-3",
          from: 4,
          position: 6,
          count: 20
        }),
        scrollTop: 200,
        scrollLeft: 0,
        listRect: null
      }
    })
    assert.deepStrictEqual(
      sortable.visible.map((item) => item.id),
      ["row-5", "row-6"]
    )
    assert.equal(sortable.phase, "idle")
    assert.equal(sortable.dragging, false)
    assert.equal(sortable.active, undefined)
    assert.equal(sortable.overlayVisible, false)
    assert.deepStrictEqual(
      sortable.announcement,
      SortableAnnouncement.Dropped({ id: "row-3", from: 4, position: 6, count: 20 })
    )
  })

  it("activates a TouchSensor drag once its delay elapses on the clock", async () => {
    const TouchList = makeTaskList(
      createSortable({
        name: "TouchSortable",
        sensors: [TouchSensor({ activationConstraint: { delay: 200, tolerance: 5 } })]
      })
    )

    await runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(TouchList, {})
        yield* play.fire(byId("alpha"), "pointerdown", pointer(10, 10, "touch"))
        yield* play.expect(rootLocator).toHaveAttribute("data-phase", "pressed")

        // A move within the tolerance before the delay neither starts nor aborts the drag.
        yield* play.fire(byId("alpha"), "pointermove", pointer(12, 12, "touch"))
        yield* TestClock.adjust("199 millis")
        yield* play.expect(rootLocator).toHaveAttribute("data-phase", "pressed")

        yield* TestClock.adjust("1 millis")
        yield* play.expect(rootLocator).toHaveAttribute("data-phase", "dragging")
        yield* play.expect(byId("alpha")).toHaveAttribute("data-dragging", "true")
      })
    )
  })

  it("lets the parent apply Reordered, so the rows follow its order", async () => {
    const TaskList = makeTaskList(Sortable)

    await runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(TaskList, {})
        yield* play.keydown(byId("alpha"), " ")
        yield* play.keydown(byId("alpha"), "ArrowDown")
        yield* play.keydown(byId("alpha"), " ")
        yield* play.expect(rootLocator).toHaveAttribute("data-phase", "idle")
        yield* play
          .expect(HtmlLocator.role("list", { name: "Tasks" }))
          .toHaveText("BetaSecond itemAlphaFirst itemGamma")
      })
    )
  })

  it("supports a custom classPrefix and the lockAxis prop", () => {
    const CustomSortable = createSortable({ name: "CustomSortable", classPrefix: "board" })

    Effect.gen(function* () {
      const s = yield* scene(CustomSortable, { items: sampleItems, lockAxis: true })

      s.expect(Locator.className("board")).toExist()
      s.expect(byId("alpha")).toHaveAttribute("class", /board-item/)

      const first = byId("alpha")
      s.fire(first, "pointerdown", pointer(10, 10))
        .emitted(SortableEvents.HeldItem({ id: "alpha", index: 0, sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.fire(first, "pointermove", pointer(40, 30)).emitted(
        SortableEvents.StartedDrag({ id: "alpha", index: 0, input: "pointer" })
      )

      s.expect(overlayLocator).toHaveStyle({ "--dnd-translate": "0px 20px" })
      s.expect(HtmlLocator.role("status")).toHaveText("Picked up Alpha. Position 1 of 3.")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("does not mark unselected rows as dragging or miscount when dragging an item outside selectedIds", () => {
    Effect.gen(function* () {
      const s = yield* scene(Sortable, {
        items: sampleItems,
        selectedIds: ["alpha", "beta"]
      })
      s.keydown(byId("gamma"), " ")
        .emitted(SortableEvents.StartedDrag({ id: "gamma", index: 2, input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.expect(byId("gamma")).toHaveAttribute("data-dragging", "true")
      s.expect(byId("alpha")).toHaveAttribute("data-dragging", false)
      s.expect(byId("beta")).toHaveAttribute("data-dragging", false)
      s.expect(Locator.attr("data-badge", "true")).toBeAbsent()
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("ignores IME composing and modified Space/Enter keydowns", () => {
    Effect.gen(function* () {
      const s = yield* scene(Sortable, { items: sampleItems })
      s.fire(byId("alpha"), "keydown", {
        key: "Enter",
        alt: false,
        ctrl: false,
        meta: false,
        shift: false,
        composing: true
      }).expectIgnored()
      s.expect(rootLocator).toHaveAttribute("data-phase", "idle")

      s.fire(byId("alpha"), "keydown", {
        key: "Enter",
        alt: false,
        ctrl: false,
        meta: true,
        shift: false,
        composing: false
      }).expectIgnored()
      s.expect(rootLocator).toHaveAttribute("data-phase", "idle")
    }).pipe(Effect.scoped, Effect.runSync)
  })
})
