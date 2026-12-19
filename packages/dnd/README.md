# @chr33s/effected-dnd

Headless drag-and-drop and sortable components built on [Effect](https://effect.website) and `effect/ui`, inspired by [dnd-kit](https://dndkit.com).

Components own drag sessions, keyboard handling, and ARIA, and return parts you apply to your own markup. Data stays yours: apply or decline emitted requests (`Reordered`, `MovedItem`, `Toggled`, `Dropped`) in your `update`.

## Install

```sh
npm install @chr33s/effected-dnd effect
```

Requires `effect` 4.2+ as a peer dependency. Optional stylesheet: `import "@chr33s/effected-dnd/styles.css"` (uses `--dnd-*` CSS variables and `effected-dnd-*` classes, customizable via `classPrefix`).

## Components

| Component            | Factory                    | Request event          | Helper                                                            |
| -------------------- | -------------------------- | ---------------------- | ----------------------------------------------------------------- |
| `Sortable`           | `createSortable`           | `Reordered`            | `reorderMultiple(items, indices, from, to)`                       |
| `DndContext`         | `createDndContext`         | `Dropped`              | custom (`{ id, overId, accepted }`)                               |
| `SortableContainers` | `createSortableContainers` | `MovedItem`            | `moveBetweenContainers(containers, fromId, fromIdx, toId, toIdx)` |
| `SortableTree`       | `createSortableTree`       | `MovedItem`, `Toggled` | `moveTreeItem(items, id, overId, depth, parentId)`                |

Factories accept function-valued config (`sensors`, `collisionDetection`, `modifiers`, `strategy`, `dropAnimation`, `onBeforeDragStart`, `name`, `classPrefix`); data and flags go in `props`. All components also emit lifecycle events: `HeldItem`, `AbortedDrag`, `StartedDrag`, `MovedOver`, `Dropped`, and `CancelledDrag`.

## Usage (`Sortable`)

```ts
import { Predicate, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { DndItemSchema, Sortable, reorderMultiple } from "@chr33s/effected-dnd"

const Message = UiSchema.TaggedEnum({
  Reordered: { from: Schema.Finite, to: Schema.Finite, indices: Schema.Array(Schema.Finite) }
})

export const Tasks = Html.component({
  name: "Tasks",
  model: Schema.Struct({ tasks: Schema.Array(DndItemSchema) }),
  message: Message
}).make({
  init: () => ({
    tasks: [
      { id: "1", label: "Buy milk" },
      { id: "2", label: "Walk dog" }
    ]
  }),
  update: {
    Reordered: ($, { from, indices, to }) =>
      $.evolve({ tasks: (tasks) => reorderMultiple(tasks, indices, from, to) })
  },
  view: (h, model) =>
    Sortable(h, {
      props: { items: model.tasks },
      onEmit: (event) =>
        Predicate.isTagged(event, "Reordered")
          ? Message.Reordered({ from: event.from, to: event.to, indices: event.indices })
          : undefined,
      view: (sortable) =>
        sortable.root(h.div).children(
          sortable.list(h.ul).children(
            sortable.visible.map((task) =>
              sortable.item({ element: h.li, id: task.id }).children(task.label)
            ),
            sortable.overlayVisible &&
              sortable.active !== undefined &&
              sortable.overlay(h.div).children(sortable.active.label)
          ),
          sortable.status(h.div).children(/* phrase sortable.announcement */)
        )
    })
})
```

### Component features

- **`Sortable`**: vertical/horizontal lists, 2D grids (`axis: "both"`), virtualization (`virtualItemHeight`, `virtualViewportHeight`), drag handles (`handle: true`), multi-select (`selectedIds`), `feedback` (`"default" | "clone" | "move" | "none"`), `portalOverlay`, and keyboard navigation (`Space`/`Enter`, arrows, `Home`/`End`, `Escape`; RTL-aware).
- **`DndContext`**: independent draggables/droppables with `accepts` filtering, collision detection, and modifiers.
- **`SortableContainers`**: Kanban cross-container sorting, empty container targets, and `accepts` validation.
- **`SortableTree`**: flattened tree (`flattenTree`, `buildTree`) with horizontal depth projection (`getProjection`), subtree movement, and collapsible branches.

## Subpath exports

- `@chr33s/effected-dnd` — Components, helpers, auto-scroll (`computeAutoScroll`), and virtualization (`computeVirtualWindow`, `virtualSlotAt`, `applyScrollCompensation`)
- `@chr33s/effected-dnd/collision` — `closestCenter`, `closestCorners`, `rectIntersection`, `pointerWithin`, `directionBiased`, `composeCollisions`, `filterAccepting`
- `@chr33s/effected-dnd/modifiers` — `restrictToVerticalAxis`, `restrictToHorizontalAxis`, `restrictToParentElement`, `restrictToWindowEdges`, `restrictToFirstScrollableAncestor`, `snapCenterToCursor`, `createSnapModifier`, `applyModifiers`
- `@chr33s/effected-dnd/sensors` — `PointerSensor`, `MouseSensor`, `TouchSensor`, `KeyboardSensor`, `evaluateActivation`, keyboard coordinate getters
- `@chr33s/effected-dnd/strategies` — `verticalListSortingStrategy`, `horizontalListSortingStrategy`, `rectSortingStrategy`, `rectSwappingStrategy`, `defaultAnimateLayoutChanges`, `defaultDropAnimation`
- `@chr33s/effected-dnd/schema` — Effect `Schema` codecs for items, containers, trees, rects, transforms, and drag state
- `@chr33s/effected-dnd/styles.css` — Themeable stylesheet

## Testing

```ts
const s =
  yield *
  HtmlScene.make(
    Sortable,
    { items },
    {
      elements: Html,
      view: (sortable, h) => sortable.list(h.ul).children(/* ... */)
    }
  )
s.keydown(Locator.attr("data-id", "1"), " ").emitted(SortableEvents.StartedDrag({/* ... */}))
```
