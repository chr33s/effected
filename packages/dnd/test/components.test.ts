import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Option, Predicate, Schema } from "effect"
import type { Scope } from "effect"
import { UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlPlay, HtmlScene } from "effect/ui/html/testing"
import { DirectionProvider } from "effect/ui/kit"
import { Locator, TestHost } from "effect/ui/testing"
import {
  ContainerSchema,
  DndContext,
  DndContextAnnouncement,
  DndContextEvents,
  DndContextMessage,
  KeyboardSensor,
  PointerSensor,
  SortableContainers,
  SortableContainersEvents,
  SortableTree,
  SortableTreeEvents,
  createSortableContainers,
  flattenTree,
  moveBetweenContainers,
  moveTreeItem
} from "../src/index.ts"
import type {
  Container,
  DndContextParts,
  DndContextProps,
  DraggableItem,
  DroppableZone,
  SortableContainersComponent,
  SortableContainersParts,
  SortableContainersProps,
  SortableTreeParts,
  SortableTreeProps,
  TreeItem
} from "../src/index.ts"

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

const phaseLocator = Locator.attr("data-phase")

const runPlay = <A, E>(effect: Effect.Effect<A, E, TestHost.TestHost | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

const sayDnd = (announcement: DndContextAnnouncement | undefined): string =>
  announcement === undefined
    ? ""
    : DndContextAnnouncement.match(announcement, {
        PickedUp: ({ id }) => `Picked up ${id}.`,
        Moved: ({ id, overId }) => `${id} is over ${overId}.`,
        Dropped: ({ id, overId }) =>
          overId === null ? `Dropped ${id}.` : `Dropped ${id} onto ${overId}.`,
        Cancelled: ({ id }) => `Cancelled dragging ${id}.`
      })

const drawDnd = <Msg>(dnd: DndContextParts, h: Html.H<Msg>, props: DndContextProps) =>
  dnd
    .root(h.div)
    .children(
      h.div.children(
        props.draggables.map((item) =>
          dnd.draggable({ element: h.div, id: item.id }).children(item.label)
        )
      ),
      h.div.children(
        props.droppables.map((zone) =>
          dnd
            .droppable({ element: h.div, id: zone.id })
            .children(
              zone.label ?? zone.id,
              dnd.active !== undefined && !dnd.accepts(zone.id) && " ✕"
            )
        )
      ),
      dnd.overlayVisible &&
        dnd.active !== undefined &&
        dnd.overlay(h.div).children(dnd.active.label),
      dnd.status(h.div).children(sayDnd(dnd.announcement))
    )

const dndScene = (props: DndContextProps) =>
  HtmlScene.make(DndContext, props, {
    elements: Html,
    view: (dnd, h) => drawDnd(dnd, h, h.props)
  })

describe("DndContext component", () => {
  const draggables: ReadonlyArray<DraggableItem> = [
    { id: "card-1", label: "Card 1", data: { type: "card" } }
  ]
  const droppables: ReadonlyArray<DroppableZone> = [
    { id: "inbox", label: "Inbox", accepts: ["card"] },
    { id: "archive", label: "Archive", accepts: ["note"] }
  ]

  it("drags a draggable onto a droppable that accepts it", () => {
    Effect.gen(function* () {
      const s = yield* dndScene({ draggables, droppables })

      const card = Locator.attr("data-draggable-id", "card-1")
      s.fire(card, "pointerdown", pointer(10, 10))
        .emitted(DndContextEvents.HeldItem({ id: "card-1", sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 100, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(100, 0, 140, 80)))
        .resolve(HtmlCommand.Measure, Option.some(rect(200, 0, 140, 80)))

      s.fire(card, "pointermove", pointer(10, 110))
        .emitted(DndContextEvents.StartedDrag({ id: "card-1", input: "pointer" }))
        .emitted(DndContextEvents.MovedOver({ id: "card-1", overId: "inbox" }))

      s.expect(Locator.attr("data-droppable-id", "inbox")).toHaveAttribute("data-over", "true")
      s.expect(Locator.attr("data-droppable-id", "inbox")).toHaveAttribute("data-accepts", "true")
      s.expect(Locator.attr("data-droppable-id", "archive")).toHaveText("Archive ✕")
      s.expect(Locator.attr("data-overlay", "true")).toHaveText("Card 1")
      // Starting wins the status over the zone reached in the same move.
      s.expect(HtmlLocator.role("status")).toHaveText("Picked up card-1.")

      s.fire(card, "pointerup", { ...pointer(10, 110), buttons: 0 })
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(DndContextEvents.Dropped({ id: "card-1", overId: "inbox", accepted: true }))
      s.expect(HtmlLocator.role("status")).toHaveText("Dropped card-1 onto inbox.")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("follows new draggables from the parent and drops by keyboard with focus restored", () => {
    Effect.gen(function* () {
      const s = yield* dndScene({ draggables, droppables })

      const nextDraggables: ReadonlyArray<DraggableItem> = [
        { id: "card-2", label: "Card 2", data: { type: "card" } }
      ]
      s.props({ draggables: nextDraggables, droppables })
      s.expect(Locator.attr("data-draggable-id", "card-1")).toBeAbsent()

      const card2 = Locator.attr("data-draggable-id", "card-2")
      s.keydown(card2, " ")
        .emitted(DndContextEvents.StartedDrag({ id: "card-2", input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 100, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(100, 0, 140, 80)))
        .resolve(HtmlCommand.Measure, Option.some(rect(200, 0, 140, 80)))
      // Only the inbox accepts a card, so End lands there too.
      s.keydown(card2, "End").emitted(DndContextEvents.MovedOver({ id: "card-2", overId: "inbox" }))
      s.keydown(card2, "ArrowDown")
      s.expect(Locator.attr("data-droppable-id", "inbox")).toHaveAttribute("data-over", "true")
      s.keydown(card2, " ")
        .emitted(DndContextEvents.Dropped({ id: "card-2", overId: "inbox", accepted: true }))
        .resolve(HtmlCommand.Focus, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("cancels on Escape, and ends a drag whose draggable the parent removed", () => {
    Effect.gen(function* () {
      const s = yield* dndScene({ draggables, droppables })
      const card = Locator.attr("data-draggable-id", "card-1")

      s.keydown(card, " ")
        .emitted(DndContextEvents.StartedDrag({ id: "card-1", input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 100, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(100, 0, 140, 80)))
        .resolve(HtmlCommand.Measure, Option.some(rect(200, 0, 140, 80)))
      s.keydown(card, "Escape")
        .emitted(DndContextEvents.CancelledDrag({ id: "card-1" }))
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
      s.expect(HtmlLocator.role("status")).toHaveText("Cancelled dragging card-1.")
      s.expect(phaseLocator).toHaveAttribute("data-phase", "idle")

      s.keydown(card, " ")
        .emitted(DndContextEvents.StartedDrag({ id: "card-1", input: "keyboard" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 100, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(100, 0, 140, 80)))
        .resolve(HtmlCommand.Measure, Option.some(rect(200, 0, 140, 80)))
      s.props({ draggables: [], droppables })
      s.expect(phaseLocator).toHaveAttribute("data-phase", "idle")
      s.subscription("changedProps", DndContextMessage.ChangedProps()).emitted(
        DndContextEvents.CancelledDrag({ id: "card-1" })
      )
    }).pipe(Effect.scoped, Effect.runSync)
  })
})

const drawBoard = <Msg>(
  board: SortableContainersParts,
  h: Html.H<Msg>,
  props: SortableContainersProps
) =>
  board.root(h.div).children(
    props.containers.map((container) =>
      board
        .container({ element: h.section, id: container.id })
        .children(
          h.h3(container.label ?? container.id),
          board
            .list(h.ul.attr("aria-label", container.label ?? container.id))
            .children(
              container.items.map((item) =>
                board.item({ element: h.li, id: item.id }).children(item.label)
              )
            )
        )
    ),
    board.status(h.div)
  )

const boardScene = (
  props: SortableContainersProps,
  component: SortableContainersComponent = SortableContainers
) =>
  HtmlScene.make(component, props, {
    elements: Html,
    view: (board, h) => drawBoard(board, h, h.props)
  })

const measureBoard = <S extends { resolve: (...args: Array<any>) => S }>(s: S): S =>
  s
    .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 200, 200)))
    .resolve(HtmlCommand.Measure, Option.some(rect(20, 10, 180, 40)))
    .resolve(HtmlCommand.Measure, Option.some(rect(70, 10, 180, 40)))
    .resolve(HtmlCommand.Measure, Option.some(rect(0, 220, 200, 200)))
    .resolve(HtmlCommand.Measure, Option.some(rect(0, 440, 200, 200)))

describe("SortableContainers component", () => {
  const containers: ReadonlyArray<Container> = [
    {
      id: "todo",
      label: "To Do",
      items: [
        { id: "t1", label: "Task 1" },
        { id: "t2", label: "Task 2" }
      ]
    },
    { id: "doing", label: "Doing", items: [] },
    { id: "done", label: "Done", items: [] }
  ]

  it("asks the parent to move an item into an empty column by keyboard", () => {
    Effect.gen(function* () {
      const s = yield* boardScene({ containers })

      const first = Locator.attr("data-id", "t1")
      measureBoard(
        s.keydown(first, " ").emitted(
          SortableContainersEvents.StartedDrag({
            itemId: "t1",
            containerId: "todo",
            input: "keyboard"
          })
        )
      )

      s.keydown(first, "ArrowRight").emitted(
        SortableContainersEvents.MovedOver({ itemId: "t1", overContainerId: "doing", overIndex: 0 })
      )
      s.expect(Locator.attr("data-container-id", "doing")).toHaveAttribute("data-over", "true")

      const move = {
        itemId: "t1",
        fromContainerId: "todo",
        toContainerId: "doing",
        fromIndex: 0,
        toIndex: 0
      }
      s.keydown(first, " ")
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(SortableContainersEvents.Dropped(move))
        .emitted(SortableContainersEvents.MovedItem(move))
        .resolve(HtmlCommand.Focus, { found: true })

      // The board is the parent's: nothing moved until it applies the request.
      s.expect(
        Locator.inside(Locator.attr("data-container-id", "todo"), Locator.attr("data-id", "t1"))
      ).toExist()
      assert.deepStrictEqual(
        moveBetweenContainers(containers, "todo", 0, "doing", 0).map((c) =>
          c.items.map((item) => item.id)
        ),
        [["t2"], ["t1"], []]
      )
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("moves across columns by keyboard with a KeyboardSensor and no coordinateGetter", () => {
    const Board = createSortableContainers({ sensors: [PointerSensor(), KeyboardSensor()] })
    Effect.gen(function* () {
      const s = yield* boardScene({ containers }, Board)
      const first = Locator.attr("data-id", "t1")
      measureBoard(
        s.keydown(first, " ").emitted(
          SortableContainersEvents.StartedDrag({
            itemId: "t1",
            containerId: "todo",
            input: "keyboard"
          })
        )
      )
      s.keydown(first, "ArrowRight").emitted(
        SortableContainersEvents.MovedOver({ itemId: "t1", overContainerId: "doing", overIndex: 0 })
      )
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("moves with End within a column and with ArrowLeft across columns right to left", () => {
    Effect.gen(function* () {
      const s = yield* boardScene({ containers })
      const first = Locator.attr("data-id", "t1")
      measureBoard(
        s.keydown(first, " ").emitted(
          SortableContainersEvents.StartedDrag({
            itemId: "t1",
            containerId: "todo",
            input: "keyboard"
          })
        )
      )

      s.keydown(first, "End").emitted(
        SortableContainersEvents.MovedOver({ itemId: "t1", overContainerId: "todo", overIndex: 1 })
      )
      s.shared(DirectionProvider, { direction: "rtl" })
      s.keydown(first, "ArrowLeft").emitted(
        SortableContainersEvents.MovedOver({ itemId: "t1", overContainerId: "doing", overIndex: 0 })
      )
      s.keydown(first, "Escape")
        .emitted(SortableContainersEvents.CancelledDrag({ itemId: "t1", containerId: "todo" }))
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("lets the parent apply MovedItem with moveBetweenContainers", async () => {
    const BoardMessage = UiSchema.TaggedEnum({
      MovedTask: {
        fromContainerId: Schema.String,
        toContainerId: Schema.String,
        fromIndex: Schema.Finite,
        toIndex: Schema.Finite
      }
    })
    const Board = Html.component({
      name: "Board",
      model: Schema.Struct({ columns: Schema.Array(ContainerSchema) }),
      message: BoardMessage
    }).make({
      init: () => ({ columns: containers }),
      update: {
        MovedTask: ($, { fromContainerId, fromIndex, toContainerId, toIndex }) =>
          $.evolve({
            columns: (columns) =>
              moveBetweenContainers(columns, fromContainerId, fromIndex, toContainerId, toIndex)
          })
      },
      view: (h, model) =>
        SortableContainers(h, {
          props: { containers: model.columns },
          onEmit: (event) =>
            Predicate.isTagged(event, "MovedItem")
              ? BoardMessage.MovedTask({
                  fromContainerId: event.fromContainerId,
                  toContainerId: event.toContainerId,
                  fromIndex: event.fromIndex,
                  toIndex: event.toIndex
                })
              : undefined,
          view: (board) => drawBoard(board, h, { containers: model.columns })
        })
    })

    await runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Board, {})
        const first = Locator.attr("data-id", "t1")
        yield* play.keydown(first, " ")
        yield* play.keydown(first, "ArrowRight")
        yield* play.keydown(first, "ArrowRight")
        yield* play.keydown(first, " ")
        yield* play.expect(HtmlLocator.role("list", { name: "Done" })).toHaveText("Task 1")
        yield* play.expect(HtmlLocator.role("list", { name: "To Do" })).toHaveText("Task 2")
      })
    )
  })
})

const drawTree = <Msg>(sortableTree: SortableTreeParts, h: Html.H<Msg>) =>
  sortableTree.root(h.div).children(
    sortableTree.tree(h.ul.attr("aria-label", "Pages")).children(
      sortableTree.rows.map(({ expanded, hasChildren, item }) =>
        sortableTree.item({ element: h.li, id: item.id }).children(
          hasChildren &&
            sortableTree
              .toggle({ element: h.button, id: item.id })
              .attr("aria-label", expanded ? "Collapse" : "Expand")
              .children(expanded ? "▾" : "▸"),
          item.label
        )
      ),
      sortableTree.overlayVisible &&
        sortableTree.active !== undefined &&
        sortableTree.overlay(h.div).children(sortableTree.active.label)
    ),
    sortableTree.status(h.div)
  )

const treeScene = (props: SortableTreeProps) =>
  HtmlScene.make(SortableTree, props, {
    elements: Html,
    view: (sortableTree, h) => drawTree(sortableTree, h)
  })

const collapse = (items: ReadonlyArray<TreeItem>, id: string, collapsed: boolean) =>
  items.map((item) => (item.id === id ? { ...item, collapsed } : item))

describe("SortableTree component", () => {
  const tree = flattenTree([
    {
      id: "parent",
      label: "Parent",
      children: [{ id: "child", label: "Child", children: [] }]
    },
    { id: "sibling", label: "Sibling", children: [] }
  ])

  it("asks the parent to collapse and expand, and shows the collapsed state it passes back", () => {
    Effect.gen(function* () {
      const s = yield* treeScene({ items: tree })

      s.expect(Locator.attr("data-id", "child")).toHaveAttribute("aria-level", "2")
      s.expect(Locator.attr("data-id", "parent")).toHaveAttribute("aria-expanded", "true")

      // A press on the toggle doesn't start a drag of its row.
      s.fire(Locator.attr("aria-label", "Collapse"), "pointerdown", pointer(5, 5))
      s.expect(phaseLocator).toHaveAttribute("data-phase", "idle")

      s.click(Locator.attr("aria-label", "Collapse")).emitted(
        SortableTreeEvents.Toggled({ id: "parent", collapsed: true })
      )
      // Still the parent's tree until it passes the change back.
      s.expect(Locator.attr("data-id", "child")).toExist()
      s.props({ items: collapse(tree, "parent", true) })
      s.expect(Locator.attr("data-id", "child")).toBeAbsent()

      s.click(Locator.attr("aria-label", "Expand")).emitted(
        SortableTreeEvents.Toggled({ id: "parent", collapsed: false })
      )
      s.props({ items: collapse(tree, "parent", false) })
      s.expect(Locator.attr("data-id", "child")).toExist()
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("toggles from the keyboard without picking up the row", () => {
    Effect.gen(function* () {
      const s = yield* treeScene({ items: tree })
      s.keydown(Locator.attr("aria-label", "Collapse"), "Enter").emitted(
        SortableTreeEvents.Toggled({ id: "parent", collapsed: true })
      )
      s.expect(phaseLocator).toHaveAttribute("data-phase", "idle")
      s.props({ items: collapse(tree, "parent", true) })
      s.keydown(Locator.attr("aria-label", "Expand"), " ").emitted(
        SortableTreeEvents.Toggled({ id: "parent", collapsed: false })
      )
      s.expect(phaseLocator).toHaveAttribute("data-phase", "idle")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("moves a row under another by keyboard depth projection, swapped right to left", () => {
    Effect.gen(function* () {
      const s = yield* treeScene({ items: tree })

      const sibling = Locator.attr("data-id", "sibling")
      s.keydown(sibling, " ").emitted(
        SortableTreeEvents.StartedDrag({ id: "sibling", depth: 0, input: "keyboard" })
      )
      s.keydown(sibling, "ArrowRight").emitted(
        SortableTreeEvents.MovedOver({
          id: "sibling",
          overId: "sibling",
          depth: 1,
          parentId: "parent"
        })
      )
      s.expect(sibling).toHaveAttribute("data-depth", "1")
      s.shared(DirectionProvider, { direction: "rtl" })
      s.keydown(sibling, "ArrowRight").emitted(
        SortableTreeEvents.MovedOver({ id: "sibling", overId: "sibling", depth: 0, parentId: null })
      )
      s.keydown(sibling, "ArrowLeft").emitted(
        SortableTreeEvents.MovedOver({
          id: "sibling",
          overId: "sibling",
          depth: 1,
          parentId: "parent"
        })
      )

      const move = { id: "sibling", depth: 1, parentId: "parent" }
      s.keydown(sibling, " ")
        .emitted(SortableTreeEvents.Dropped(move))
        .emitted(SortableTreeEvents.MovedItem({ ...move, overId: "sibling" }))
        .resolve(HtmlCommand.Focus, { found: true })

      assert.deepStrictEqual(moveTreeItem(tree, "sibling", "sibling", 1, "parent"), [
        { id: "parent", label: "Parent", parentId: null, depth: 0 },
        { id: "child", label: "Child", parentId: "parent", depth: 1 },
        { id: "sibling", label: "Sibling", parentId: "parent", depth: 1 }
      ])
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("drags an expanded parent by pointer with an overlay, and ignores a cancel while pressed", () => {
    Effect.gen(function* () {
      const s = yield* treeScene({ items: tree })

      // Pressing and cancelling before activation resets without CancelledDrag.
      const parentEl = Locator.attr("data-id", "parent")
      s.fire(parentEl, "pointerdown", pointer(10, 10))
        .emitted(SortableTreeEvents.HeldItem({ id: "parent", sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 200, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(90, 0, 200, 40)))
      s.keydown(parentEl, "Escape")
      s.expect(phaseLocator).toHaveAttribute("data-phase", "idle")

      // Dragging an expanded parent hides its child and renders the overlay.
      s.fire(parentEl, "pointerdown", pointer(10, 10))
        .emitted(SortableTreeEvents.HeldItem({ id: "parent", sensor: "pointer" }))
        .resolve(HtmlCommand.Measure, Option.some(rect(0, 0, 200, 40)))
        .resolve(HtmlCommand.Measure, Option.some(rect(90, 0, 200, 40)))

      s.fire(parentEl, "pointermove", pointer(10, 105))
        .emitted(SortableTreeEvents.StartedDrag({ id: "parent", depth: 0, input: "pointer" }))
        .emitted(
          SortableTreeEvents.MovedOver({
            id: "parent",
            overId: "sibling",
            depth: 0,
            parentId: null
          })
        )
      s.expect(Locator.attr("data-overlay", "true")).toHaveText("Parent")
      s.expect(Locator.attr("data-id", "child")).toBeAbsent()

      s.fire(parentEl, "pointerup", { ...pointer(10, 105), buttons: 0 })
        .resolve(HtmlCommand.WaitForAnimations, { found: true })
        .emitted(SortableTreeEvents.Dropped({ id: "parent", depth: 0, parentId: null }))
        .emitted(
          SortableTreeEvents.MovedItem({
            id: "parent",
            overId: "sibling",
            depth: 0,
            parentId: null
          })
        )
      assert.deepStrictEqual(
        moveTreeItem(tree, "parent", "sibling", 0, null).map((item) => item.id),
        ["sibling", "parent", "child"]
      )
    }).pipe(Effect.scoped, Effect.runSync)
  })
})
