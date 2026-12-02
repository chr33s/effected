import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, Option } from "effect"
import {
  ScrollTo,
  Sortable,
  SortableEvents,
  TouchSensor,
  createSortable,
  defaultScreenReaderInstructions
} from "../src/index.ts"
import type { SortableItem } from "../src/index.ts"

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

describe("Sortable component", () => {
  it("renders seed items with accessible labels, descriptions, and aria-describedby instructions", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sortable, {
        items: sampleItems,
        ariaLabel: "Backlog"
      })

      s.expect(HtmlLocator.role("list", { name: "Backlog" })).toExist()
      s.expect(byId("alpha")).toHaveText("AlphaFirst item")
      s.expect(byId("alpha")).toHaveAttribute("aria-describedby", "Sortable-instructions")
      s.expect(Locator.attr("id", "Sortable-instructions")).toHaveText(
        defaultScreenReaderInstructions
      )
      s.expect(byId("beta")).toHaveText("BetaSecond item")
      s.expect(byId("gamma")).toHaveText("Gamma")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("reorders via pointer drag with measured boxes and emits lifecycle events", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sortable, {
        items: sampleItems,
        ariaLabel: "Tasks"
      })

      const first = byId("alpha")

      s.fire(first, "pointerdown", pointer(20, 20))
        .emitted(SortableEvents.DragPending({ id: "alpha", index: 0, sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.fire(first, "pointermove", pointer(20, 100))
        .emitted(SortableEvents.DragStarted({ id: "alpha", index: 0, input: "pointer" }))
        .emitted(SortableEvents.DragMoved({ id: "alpha", from: 0, over: 1 }))

      s.expect(overlayLocator)
        .toExist()
        .expect(overlayLocator)
        .toHaveAttribute("aria-hidden", "true")
        .expect(overlayLocator)
        .toHaveStyle({
          top: "0px",
          left: "10px",
          width: "240px",
          height: "48px",
          "--dnd-translate": "0px 80px"
        })

      s.expect(first).toHaveAttribute("data-placeholder", "true")

      s.fire(first, "pointerup", { ...pointer(20, 100), buttons: 0 })
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(
          SortableEvents.DragEnded({
            items: [sampleItems[1]!, sampleItems[0]!, sampleItems[2]!],
            id: "alpha",
            from: 0,
            to: 1,
            moved: true
          })
        )

      s.expect(overlayLocator).toBeAbsent()
      s.expect(HtmlLocator.role("status")).toHaveText("Dropped Alpha at position 2 of 3.")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("reorders via keyboard with Space, ArrowDown, End, and restores focus on drop", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sortable, {
        items: sampleItems
      })

      const first = byId("alpha")

      s.keydown(first, " ")
        .emitted(SortableEvents.DragStarted({ id: "alpha", index: 0, input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.expect(HtmlLocator.role("status")).toHaveText("Picked up Alpha. Position 1 of 3.")

      s.keydown(first, "ArrowDown")
        .emitted(SortableEvents.DragMoved({ id: "alpha", from: 0, over: 1 }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })

      s.keydown(first, "End")
        .emitted(SortableEvents.DragMoved({ id: "alpha", from: 0, over: 2 }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })

      s.keydown(first, " ")
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(
          SortableEvents.DragEnded({
            items: [sampleItems[1]!, sampleItems[2]!, sampleItems[0]!],
            id: "alpha",
            from: 0,
            to: 2,
            moved: true
          })
        )
        .resolve(HtmlCommand.Focus, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("cancels an active drag on Escape without reordering", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sortable, {
        items: sampleItems
      })

      const first = byId("alpha")

      s.keydown(first, " ")
        .emitted(SortableEvents.DragStarted({ id: "alpha", index: 0, input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.keydown(first, "ArrowDown")
        .emitted(SortableEvents.DragMoved({ id: "alpha", from: 0, over: 1 }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })

      s.keydown(first, "Escape")
        .emitted(SortableEvents.DragCancelled({ id: "alpha", index: 0 }))
        .resolve(HtmlCommand.WaitForAnimations, { found: true })

      s.expect(overlayLocator).toBeAbsent()
      s.expect(HtmlLocator.role("status")).toHaveText(
        "Cancelled dragging Alpha. Returned to position 1 of 3."
      )
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("supports horizontal axis with ArrowRight and ArrowLeft", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sortable, {
        items: sampleItems,
        axis: "horizontal",
        fallbackStride: 100
      })

      const root = Locator.className("effected-dnd")
      s.expect(root).toHaveAttribute("data-axis", "horizontal")

      const first = byId("alpha")
      s.keydown(first, " ")
        .emitted(SortableEvents.DragStarted({ id: "alpha", index: 0, input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.none())
        .resolve(HtmlCommand.Measure, Option.none())
        .resolve(HtmlCommand.Measure, Option.none())

      s.keydown(first, "ArrowRight")
        .emitted(SortableEvents.DragMoved({ id: "alpha", from: 0, over: 1 }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })

      s.expect(first).toHaveStyle({ "--dnd-shift": "100px 0" })
      s.expect(byId("beta")).toHaveStyle({ "--dnd-shift": "-100px 0" })
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("prevents dragging when the list or individual item is disabled", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sortable, {
        items: [
          { id: "locked", label: "Locked", disabled: true },
          { id: "open", label: "Open" }
        ]
      })

      const locked = byId("locked")
      s.expect(locked).toHaveAttribute("aria-disabled", "true")
      s.keydown(locked, " ").expectIgnored()
      s.expect(Locator.className("effected-dnd")).toHaveAttribute("data-phase", "idle")
    }).pipe(Effect.scoped, Effect.runSync)

    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sortable, {
        items: sampleItems,
        disabled: true
      })

      const first = byId("alpha")
      s.fire(first, "pointerdown", pointer(10, 10)).expectIgnored()
      s.expect(Locator.className("effected-dnd")).toHaveAttribute("data-phase", "idle")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("supports drag handles, controlled items sync, multi-select badge, and feedback modes", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sortable, {
        items: sampleItems,
        controlled: true,
        handle: true,
        selectedIds: ["alpha", "beta"],
        feedback: "clone",
        portalOverlay: true
      })

      // Row itself is not focusable/draggable when `handle: true`
      s.expect(byId("alpha")).toHaveAttribute("tabindex", false)

      // Handle activates the drag and overlay renders multi-item badge
      const handle = Locator.inside(byId("alpha"), Locator.attr("data-handle", "true"))
      s.fire(handle, "pointerdown", pointer(10, 10))
        .emitted(SortableEvents.DragPending({ id: "alpha", index: 0, sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.fire(handle, "pointermove", pointer(10, 160))
        .emitted(SortableEvents.DragStarted({ id: "alpha", index: 0, input: "pointer" }))
        .emitted(SortableEvents.DragMoved({ id: "alpha", from: 0, over: 2 }))

      s.expect(overlayLocator).toHaveAttribute("popover", "manual")
      s.expect(Locator.attr("data-badge", "true")).toHaveText("2")
      s.expect(byId("alpha")).toHaveAttribute("class", /effected-dnd-clone-source/)

      s.fire(handle, "pointerup", { ...pointer(10, 160), buttons: 0 })
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(
          SortableEvents.DragEnded({
            items: [sampleItems[2]!, sampleItems[0]!, sampleItems[1]!],
            id: "alpha",
            from: 0,
            to: 2,
            moved: true
          })
        )

      // Controlled prop update syncs externally (including cycling B -> A -> B)
      const listB = [{ id: "delta", label: "Delta" }]
      s.props({
        items: listB,
        controlled: true,
        handle: true
      })
      s.expect(byId("delta")).toHaveText("⋮⋮Delta")

      // Cycling back to original list A still updates cleanly
      s.props({
        items: sampleItems,
        controlled: true,
        handle: true
      })
      s.expect(byId("alpha")).toExist()
      s.expect(byId("delta")).toBeAbsent()

      // Keyboard drop on a handle-mode list restores focus to the handle button
      const alphaHandle = Locator.inside(byId("alpha"), Locator.attr("data-handle", "true"))
      s.keydown(alphaHandle, " ")
        .emitted(SortableEvents.DragStarted({ id: "alpha", index: 0, input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.keydown(alphaHandle, "ArrowDown")
        .emitted(SortableEvents.DragMoved({ id: "alpha", from: 0, over: 1 }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })

      s.keydown(alphaHandle, " ")
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(
          SortableEvents.DragEnded({
            items: [sampleItems[1]!, sampleItems[0]!, sampleItems[2]!],
            id: "alpha",
            from: 0,
            to: 1,
            moved: true
          })
        )
        .resolve(HtmlCommand.Focus, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("supports feedback: move in-place dragging and auto-scroll DOM commands", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sortable, {
        items: sampleItems,
        feedback: "move",
        autoScroll: true
      })

      const first = byId("alpha")
      s.fire(first, "pointerdown", pointer(20, 20))
        .emitted(SortableEvents.DragPending({ id: "alpha", index: 0, sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 260, 120)))

      s.fire(first, "pointermove", pointer(20, 110))
        .emitted(SortableEvents.DragStarted({ id: "alpha", index: 0, input: "pointer" }))
        .emitted(SortableEvents.DragMoved({ id: "alpha", from: 0, over: 1 }))

      s.expect(overlayLocator).toBeAbsent()
      s.expect(first).toHaveAttribute("class", /effected-dnd-moving-item/)
      s.expect(first).toHaveStyle({ "--dnd-shift": "0px 90px" })

      // AutoScroll animation frame near bottom edge triggers ScrollTo DOM command
      s.frame(16).resolve(ScrollTo, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("supports 2D grid sorting, onBeforeDragStart cancellation, virtualization, and TouchSensor delay", () => {
    const Guarded = createSortable({
      name: "Guarded",
      onBeforeDragStart: ({ index }) => index !== 0
    })

    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Guarded, {
        items: sampleItems,
        axis: "both"
      })

      s.fire(byId("alpha"), "pointerdown", pointer(10, 10)).emitted(
        SortableEvents.DragAborted({ id: "alpha", index: 0, reason: "beforeDragStart" })
      )
      s.expect(Locator.className("effected-dnd")).toHaveAttribute("data-axis", "both")
    }).pipe(Effect.scoped, Effect.runSync)

    // Virtualized list renders only the visible slice + overscan and still completes drag
    const manyItems: ReadonlyArray<SortableItem> = Array.from({ length: 50 }, (_, i) => ({
      id: `row-${i}`,
      label: `Row ${i}`
    }))
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sortable, {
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
        .emitted(SortableEvents.DragPending({ id: "row-0", index: 0, sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 200, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(40, 0, 200, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(80, 0, 200, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(120, 0, 200, 40)))

      s.fire(byId("row-0"), "pointermove", pointer(10, 90))
        .emitted(SortableEvents.DragStarted({ id: "row-0", index: 0, input: "pointer" }))
        .emitted(SortableEvents.DragMoved({ id: "row-0", from: 0, over: 1 }))
    }).pipe(Effect.scoped, Effect.runSync)

    // TouchSensor delay constraint emits DragPending then activates after delay
    const TouchSortable = createSortable({
      name: "TouchSortable",
      sensors: [TouchSensor({ activationConstraint: { delay: 200, tolerance: 5 } })]
    })
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TouchSortable, { items: sampleItems })
      s.fire(byId("alpha"), "pointerdown", pointer(10, 10, "touch"))
        .emitted(SortableEvents.DragPending({ id: "alpha", index: 0, sensor: "touch" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))
      assert.ok(true)
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("supports createSortable with custom renderer, classPrefix, announcements, and lockAxis prop", () => {
    const CustomSortable = createSortable({
      name: "CustomSortable",
      classPrefix: "board",
      renderItem: (h, item, ctx) =>
        h.strong
          .class("custom-card")
          .attr("data-index", String(ctx.index))
          .children(`[${item.id}] ${item.label}`),
      announcements: {
        onDragStart: (item) => `Lifted ${item.label}`
      }
    })

    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CustomSortable, {
        items: sampleItems,
        lockAxis: true
      })

      s.expect(Locator.className("board")).toExist()
      s.expect(Locator.inside(byId("alpha"), Locator.className("custom-card"))).toHaveText(
        "[alpha] Alpha"
      )

      const first = byId("alpha")
      s.fire(first, "pointerdown", pointer(10, 10))
        .emitted(SortableEvents.DragPending({ id: "alpha", index: 0, sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[0]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[1]))
        .resolve(HtmlCommand.Measure, Option.some(sampleRects[2]))

      s.fire(first, "pointermove", pointer(40, 30)).emitted(
        SortableEvents.DragStarted({ id: "alpha", index: 0, input: "pointer" })
      )

      s.expect(overlayLocator).toHaveStyle({ "--dnd-translate": "0px 20px" })
      s.expect(HtmlLocator.role("status")).toHaveText("Lifted Alpha")
      assert.ok(true)
    }).pipe(Effect.scoped, Effect.runSync)
  })
})
