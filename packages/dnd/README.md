# @chr33s/effected-dnd

Headless drag-and-drop and sortable components built on [Effect](https://effect.website) and its built-in UI modules (`effect/ui`, `effect/ui/html`), inspired by [dnd-kit](https://dndkit.com).

Each component is **headless**: it owns the drag session, the keyboard handling and the ARIA, and returns parts that you apply to your own markup with your own `h`. Your data stays yours: the components read it from props and emit a request (`Reordered`, `MovedItem`, `Toggled`) when a drag or a toggle changes it. Apply the request in your `update`, or decline it.

## Installation

```sh
npm install @chr33s/effected-dnd effect
```

`effect` 4.2 or later is a peer dependency. Import the optional stylesheet with `import "@chr33s/effected-dnd/styles.css"`; parts add its `effected-dnd-*` classes (rename them with `classPrefix`).

## Components

| Component            | Factory                    | Request event          | Apply it with                                            |
| :------------------- | :------------------------- | :--------------------- | :------------------------------------------------------- |
| `Sortable`           | `createSortable`           | `Reordered`            | `reorderMultiple(items, indices, from, to)`              |
| `DndContext`         | `createDndContext`         | `Dropped`              | your own logic: `{ id, overId, accepted }`               |
| `SortableContainers` | `createSortableContainers` | `MovedItem`            | `moveBetweenContainers(containers, from…, fromIndex, …)` |
| `SortableTree`       | `createSortableTree`       | `MovedItem`, `Toggled` | `moveTreeItem(items, id, overId, depth, parentId)`       |

The factories take function-valued configuration (`sensors`, `collisionDetection`, `modifiers`, `strategy`, `dropAnimation`, `onBeforeDragStart`, `name`, `classPrefix`); data and flags go in props. Every component also emits its drag lifecycle: `HeldItem` (a pointer press waiting for its activation constraint), `AbortedDrag`, `StartedDrag`, `MovedOver`, `Dropped` and `CancelledDrag`.

### `Sortable`

Sortable vertical lists, horizontal lists, 2D grids (`axis: "both"`), and virtualized lists (`virtualItemHeight` + `virtualViewportHeight`).

```ts
import { Predicate, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import {
  DndItemSchema,
  Sortable,
  SortableAnnouncement,
  defaultScreenReaderInstructions,
  reorderMultiple
} from "@chr33s/effected-dnd"

const TasksMessage = UiSchema.TaggedEnum({
  ReorderedTasks: {
    from: Schema.Finite,
    to: Schema.Finite,
    indices: Schema.Array(Schema.Finite)
  }
})

// The status is data: phrase it in the user's language.
const say = (announcement: SortableAnnouncement | undefined, label: (id: string) => string) =>
  announcement === undefined
    ? ""
    : SortableAnnouncement.match(announcement, {
        PickedUp: ({ count, id, position }) => `Picked up ${label(id)}, ${position} of ${count}.`,
        Moved: ({ count, id, position }) => `${label(id)} moved to ${position} of ${count}.`,
        Dropped: ({ count, id, position }) => `Dropped ${label(id)} at ${position} of ${count}.`,
        Cancelled: ({ id, position }) => `Cancelled. ${label(id)} is back at ${position}.`
      })

export const Tasks = Html.component({
  name: "Tasks",
  model: Schema.Struct({ tasks: Schema.Array(DndItemSchema) }),
  message: TasksMessage
}).make({
  init: () => ({
    tasks: [
      { id: "milk", label: "Buy milk" },
      { id: "dog", label: "Walk the dog" }
    ]
  }),
  update: {
    ReorderedTasks: ($, { from, indices, to }) =>
      $.evolve({ tasks: (tasks) => reorderMultiple(tasks, indices, from, to) })
  },
  view: (h, model) => {
    const label = (id: string) => model.tasks.find((task) => task.id === id)?.label ?? id
    return Sortable(h, {
      props: { items: model.tasks },
      onEmit: (event) =>
        Predicate.isTagged(event, "Reordered")
          ? TasksMessage.ReorderedTasks({ from: event.from, to: event.to, indices: event.indices })
          : undefined,
      view: (sortable) =>
        sortable.root(h.div).children(
          sortable.list(h.ul.attr("aria-label", "Tasks")).children(
            sortable.visible.map((task) =>
              sortable.item({ element: h.li, id: task.id }).children(task.label)
            ),
            sortable.overlayVisible &&
              sortable.active !== undefined &&
              sortable.overlay(h.div).children(sortable.active.label)
          ),
          sortable.description(h.div).children(defaultScreenReaderInstructions),
          sortable.status(h.div).children(say(sortable.announcement, label))
        )
    })
  }
})
```

Parts: `root`, `list`, `item({ element, id })`, `handle({ element, id })` (a `<button>`, with `handle: true`), `overlay(element)`, `badge` (the selection count inside the overlay), `description` (the instructions items point to with `aria-describedby`) and `status` (a polite live region). Values: `phase`, `dragging`, `active`, `count`, `overlayVisible`, `announcement` and `visible` (the virtual window, or every item).

- **Drag handles**: pass `handle: true` and draw `sortable.handle({ element: h.button, id })` in each item; give it an `aria-label`.
- **Multi-item batch dragging**: pass `selectedIds`; `Reordered.indices` lists every selected row, and `count` feeds the overlay's `badge`.
- **Feedback & portal overlay**: `feedback: "default" | "clone" | "move" | "none"`, `portalOverlay: true`, and `dropAnimation` in the factory.
- **Keyboard**: `Space`/`Enter` picks up and drops, the arrow keys, `Home` and `End` move (via kit `ListNavigation`, so `ArrowLeft`/`ArrowRight` swap under a right-to-left `DirectionProvider`), and `Escape` cancels. `prefers-reduced-motion` skips the drop animation.
- **Changed items**: if `items` loses the dragged row, or changes its index, mid-drag, the drag ends with `CancelledDrag`.

### `DndContext`

Independent draggables and droppable zones with `accepts` type filtering, `onBeforeDragStart`, pluggable collision detection and transform modifiers. Parts: `root`, `draggable({ element, id })`, `droppable({ element, id })`, `overlay(element)` and `status`; values `active`, `overId`, `accepts(zoneId)`, `overlayVisible` and `announcement` (`DndContextAnnouncement`). `Dropped { id, overId, accepted }` tells you where an item landed; what that changes is up to you.

```ts
DndContext(h, {
  props: { draggables: model.cards, droppables: model.zones },
  onEmit: (event) =>
    Predicate.isTagged(event, "Dropped") && event.accepted && event.overId !== null
      ? Message.FiledCard({ id: event.id, zone: event.overId })
      : undefined,
  view: (dnd) =>
    dnd
      .root(h.div)
      .children(
        h.div
          .class("effected-dnd-draggables")
          .children(
            model.cards.map((card) =>
              dnd.draggable({ element: h.div, id: card.id }).children(card.label)
            )
          ),
        h.div
          .class("effected-dnd-droppables")
          .children(
            model.zones.map((zone) =>
              dnd.droppable({ element: h.div, id: zone.id }).children(zone.label)
            )
          ),
        dnd.status(h.div).children(/* phrase dnd.announcement */)
      )
})
```

### `SortableContainers`

Multi-container (Kanban) sorting with cross-container movement, empty container targets, `accepts` validation, and keyboard movement across columns (`ArrowLeft`/`ArrowRight`, swapped right to left). Parts: `root`, `container({ element, id })`, `list`, `item({ element, id })`, `overlay(element)` and `status`; values `active`, `over`, `overlayVisible` and `announcement` (`SortableContainersAnnouncement`). Apply `MovedItem` with `moveBetweenContainers(containers, fromContainerId, fromIndex, toContainerId, toIndex)`.

### `SortableTree`

Hierarchical sortable tree over a flattened list (`flattenTree`, `buildTree`), with horizontal depth projection (`getProjection`), subtree movement and collapsible branches. Parts: `root`, `tree` (`role="tree"`), `item({ element, id })`, `toggle({ element, id })` (a `<button>`), `overlay(element)` and `status`; values `rows` (`{ item, depth, hasChildren, expanded }`, without the children of collapsed or dragged rows), `active`, `projection`, `overlayVisible` and `announcement` (`SortableTreeAnnouncement`). Apply `MovedItem` with `moveTreeItem(items, id, overId, depth, parentId)` and `Toggled { id, collapsed }` by setting `collapsed` on the item.

## Testing

A headless component's Scene takes your closure in `view`:

```ts
const s = yield* HtmlScene.make(Sortable, { items }, {
  elements: Html,
  view: (sortable, h) => sortable.list(h.ul).children(/* … */)
})
s.keydown(Locator.attr("data-id", "milk"), " ").emitted(SortableEvents.StartedDrag({ … }))
```

Test the request your parent applies in an `HtmlPlay` of the parent, and the activation delay of a `TouchSensor` with `TestClock`.

## Plugins & Engines

- **Collision detection (`@chr33s/effected-dnd/collision`)**: `closestCenter`, `closestCorners`, `rectIntersection`, `pointerWithin`, `directionBiased`, `composeCollisions`, `filterAccepting`.
- **Modifiers (`@chr33s/effected-dnd/modifiers`)**: `restrictToVerticalAxis`, `restrictToHorizontalAxis`, `restrictToParentElement`, `restrictToWindowEdges`, `restrictToFirstScrollableAncestor`, `snapCenterToCursor`, `createSnapModifier`, `applyModifiers`.
- **Sensors & constraints (`@chr33s/effected-dnd/sensors`)**: `PointerSensor`, `MouseSensor`, `TouchSensor`, `KeyboardSensor`, `evaluateActivation` (distance, directional tolerance, delay + tolerance), `sortableKeyboardCoordinates`, `gridKeyboardCoordinates`, `multiContainerKeyboardCoordinates` (the list getters follow kit `ListNavigation` and take `rtl`).
- **Sorting strategies (`@chr33s/effected-dnd/strategies`)**: `verticalListSortingStrategy`, `horizontalListSortingStrategy`, `rectSortingStrategy`, `rectSwappingStrategy`, `defaultAnimateLayoutChanges`, `defaultDropAnimation`.
- **Auto-scroll & virtualization (`@chr33s/effected-dnd`)**: `computeAutoScroll`, `computeVirtualWindow`, `virtualSlotAt`, `applyScrollCompensation`.
- **Schemas (`@chr33s/effected-dnd/schema`)**: Effect `Schema` definitions and codecs for items, containers, trees, rects, transforms, and drag state.
- **Styles (`@chr33s/effected-dnd/styles.css`)**: Themeable stylesheet using `--dnd-*` CSS custom properties.
