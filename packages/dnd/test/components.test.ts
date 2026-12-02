import { describe, it } from "node:test"
import { HtmlCommand } from "@effect/ui/html"
import { HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, Option } from "effect"
import {
  DndContext,
  DndContextEvents,
  SortableContainers,
  SortableContainersEvents,
  SortableTree,
  SortableTreeEvents,
  flattenTree
} from "../src/index.ts"
import type { Container, DraggableItem, DroppableZone } from "../src/index.ts"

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

const pointer = (x: number, y: number) => ({
  pointerId: 1,
  pointerType: "mouse" as const,
  button: 0,
  buttons: 1,
  x,
  y,
  shift: false,
  ctrl: false,
  alt: false,
  meta: false
})

describe("DndContext component", () => {
  it("supports independent Draggable and Droppable zones with accepts validation", () => {
    const draggables: ReadonlyArray<DraggableItem> = [
      { id: "card-1", label: "Card 1", data: { type: "card" } }
    ]
    const droppables: ReadonlyArray<DroppableZone> = [
      { id: "inbox", label: "Inbox", accepts: ["card"] },
      { id: "archive", label: "Archive", accepts: ["note"] }
    ]

    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DndContext, { draggables, droppables })

      const card = Locator.attr("data-draggable-id", "card-1")
      s.fire(card, "pointerdown", pointer(10, 10))
        .emitted(DndContextEvents.DragPending({ id: "card-1", sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 100, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(100, 0, 140, 80)))
        .resolve(HtmlCommand.Measure, Option.some(rect(200, 0, 140, 80)))

      s.fire(card, "pointermove", pointer(10, 110))
        .emitted(DndContextEvents.DragStarted({ id: "card-1", input: "pointer" }))
        .emitted(DndContextEvents.DragOver({ activeId: "card-1", overId: "inbox" }))

      s.expect(Locator.attr("data-droppable-id", "inbox")).toHaveAttribute("data-over", "true")

      s.fire(card, "pointerup", { ...pointer(10, 110), buttons: 0 })
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(
          DndContextEvents.DragEnded({
            activeId: "card-1",
            overId: "inbox",
            accepted: true
          })
        )

      // Controlled prop update and keyboard drop focus restoration
      const nextDraggables: ReadonlyArray<DraggableItem> = [
        { id: "card-2", label: "Card 2", data: { type: "card" } }
      ]
      s.props({ draggables: nextDraggables, droppables, controlled: true })
      const card2 = Locator.attr("data-draggable-id", "card-2")
      s.keydown(card2, " ")
        .emitted(DndContextEvents.DragStarted({ id: "card-2", input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 100, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(100, 0, 140, 80)))
        .resolve(HtmlCommand.Measure, Option.some(rect(200, 0, 140, 80)))
      s.keydown(card2, "ArrowDown").emitted(
        DndContextEvents.DragOver({ activeId: "card-2", overId: "inbox" })
      )
      s.keydown(card2, " ")
        .emitted(
          DndContextEvents.DragEnded({ activeId: "card-2", overId: "inbox", accepted: true })
        )
        .resolve(HtmlCommand.Focus, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })
})

describe("SortableContainers component", () => {
  it("moves items across containers including empty columns via keyboard", () => {
    const containers: ReadonlyArray<Container> = [
      {
        id: "todo",
        label: "To Do",
        items: [
          { id: "t1", label: "Task 1" },
          { id: "t2", label: "Task 2" }
        ]
      },
      {
        id: "done",
        label: "Done",
        items: []
      }
    ]

    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SortableContainers, { containers })

      const first = Locator.attr("data-id", "t1")
      s.keydown(first, " ")
        .emitted(
          SortableContainersEvents.DragStarted({
            itemId: "t1",
            containerId: "todo",
            input: "keyboard"
          })
        )
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 200, 200)))
        .resolve(HtmlCommand.Measure, Option.some(rect(20, 10, 180, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(70, 10, 180, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 220, 200, 200)))

      s.keydown(first, "ArrowRight").emitted(
        SortableContainersEvents.DragOver({
          itemId: "t1",
          overContainerId: "done",
          overIndex: 0
        })
      )

      s.keydown(first, " ")
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(
          SortableContainersEvents.DragEnded({
            containers: [
              { id: "todo", label: "To Do", items: [{ id: "t2", label: "Task 2" }] },
              { id: "done", label: "Done", items: [{ id: "t1", label: "Task 1" }] }
            ],
            itemId: "t1",
            fromContainerId: "todo",
            toContainerId: "done",
            fromIndex: 0,
            toIndex: 0,
            moved: true
          })
        )
        .resolve(HtmlCommand.Focus, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })
})

describe("SortableTree component", () => {
  const tree = flattenTree([
    {
      id: "parent",
      label: "Parent",
      children: [{ id: "child", label: "Child", children: [] }]
    },
    { id: "sibling", label: "Sibling", children: [] }
  ])

  it("supports hierarchical collapse/expand and keyboard depth projection", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SortableTree, { items: tree })

      s.expect(Locator.attr("data-id", "child")).toHaveAttribute("aria-level", "2")

      // Collapse parent
      s.click(Locator.attr("aria-label", "Collapse"))
      s.expect(Locator.attr("data-id", "child")).toBeAbsent()

      // Expand parent again
      s.click(Locator.attr("aria-label", "Expand"))
      s.expect(Locator.attr("data-id", "child")).toExist()

      // Keyboard drag sibling under parent at depth 1 restores focus on drop
      const sibling = Locator.attr("data-id", "sibling")
      s.keydown(sibling, " ").emitted(
        SortableTreeEvents.DragStarted({ id: "sibling", depth: 0, input: "keyboard" })
      )
      s.keydown(sibling, "ArrowRight").emitted(
        SortableTreeEvents.DragMoved({
          id: "sibling",
          overId: "sibling",
          depth: 1,
          parentId: "parent"
        })
      )
      s.keydown(sibling, " ")
        .emitted(
          SortableTreeEvents.DragEnded({
            items: [
              { id: "parent", label: "Parent", parentId: null, depth: 0, collapsed: false },
              { id: "child", label: "Child", parentId: "parent", depth: 1 },
              { id: "sibling", label: "Sibling", parentId: "parent", depth: 1 }
            ],
            id: "sibling",
            depth: 1,
            parentId: "parent"
          })
        )
        .resolve(HtmlCommand.Focus, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("supports pointer dragging an expanded parent with overlay and ignores cancel while pressed", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SortableTree, { items: tree })

      // Pressing and cancelling before activation resets cleanly without emitting DragCancelled
      const parentEl = Locator.attr("data-id", "parent")
      s.fire(parentEl, "pointerdown", pointer(10, 10))
        .emitted(SortableTreeEvents.DragPending({ id: "parent", sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 200, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(90, 0, 200, 40)))
      s.keydown(parentEl, "Escape")

      // Pointer drag of an expanded parent aligns slots without its hidden child and renders overlay
      s.fire(parentEl, "pointerdown", pointer(10, 10))
        .emitted(SortableTreeEvents.DragPending({ id: "parent", sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 200, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(90, 0, 200, 40)))

      s.fire(parentEl, "pointermove", pointer(10, 105))
        .emitted(SortableTreeEvents.DragStarted({ id: "parent", depth: 0, input: "pointer" }))
        .emitted(
          SortableTreeEvents.DragMoved({
            id: "parent",
            overId: "sibling",
            depth: 0,
            parentId: null
          })
        )
      s.expect(Locator.attr("data-overlay", "true")).toExist()

      s.fire(parentEl, "pointerup", { ...pointer(10, 105), buttons: 0 })
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(
          SortableTreeEvents.DragEnded({
            items: [
              { id: "sibling", label: "Sibling", parentId: null, depth: 0 },
              { id: "parent", label: "Parent", parentId: null, depth: 0 },
              { id: "child", label: "Child", parentId: "parent", depth: 1 }
            ],
            id: "parent",
            depth: 0,
            parentId: null
          })
        )
    }).pipe(Effect.scoped, Effect.runSync)
  })
})
