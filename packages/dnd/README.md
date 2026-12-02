# @chr33s/effected-dnd

Feature-complete drag-and-drop and sortable toolkit built on [Effect](https://effect.website) and [`@effect/ui`](https://github.com/Effect-TS/ui), inspired by [dnd-kit](https://dndkit.com).

## Installation

```sh
npm install @chr33s/effected-dnd effect @effect/ui
```

## Components

### `Sortable` / `createSortable`

Sortable vertical lists, horizontal lists, 2D grids (`axis: "both"`), and virtualized lists (`virtualItemHeight` + `virtualViewportHeight`).

- **Controlled or seeded items**: Read `items` once on mount by default, or pass `controlled: true` to sync external updates.
- **Drag handles**: Pass `handle: true` (and optional `renderHandle`) to restrict drag activation to a handle button.
- **Multi-item batch dragging**: Pass `selectedIds` to reorder multiple selected items together with a count badge on the overlay.
- **Feedback & portal overlay**: Configure `feedback: "default" | "clone" | "move" | "none"`, `portalOverlay: true`, custom `renderOverlay`, and `dropAnimation`.
- **Accessibility**: `aria-describedby` screen-reader instructions, `role="status"` live announcements, full keyboard sorting (`Space`/`Enter`, Arrow keys, `Home`/`End`, `Escape`), and `prefers-reduced-motion`.

### `DndContext` / `createDndContext`

Independent `Draggable` items and `Droppable` target zones with `accepts` type filtering, `onBeforeDragStart`, pluggable collision detection, transform modifiers, and `DragOverlay`.

### `SortableContainers` / `createSortableContainers`

Multi-container / Kanban column sorting with cross-container movement, empty container drop targets, `accepts` validation, and keyboard navigation across columns (`ArrowLeft`/`ArrowRight`).

### `SortableTree` / `createSortableTree`

Hierarchical sortable tree with horizontal depth projection (`getProjection`), subtree movement (`moveTreeItem`), and collapsible branches (`flattenTree`, `buildTree`, `removeChildrenOf`).

## Plugins & Engines

- **Collision detection (`@chr33s/effected-dnd/collision`)**: `closestCenter`, `closestCorners`, `rectIntersection`, `pointerWithin`, `directionBiased`, `composeCollisions`, `filterAccepting`.
- **Modifiers (`@chr33s/effected-dnd/modifiers`)**: `restrictToVerticalAxis`, `restrictToHorizontalAxis`, `restrictToParentElement`, `restrictToWindowEdges`, `restrictToFirstScrollableAncestor`, `snapCenterToCursor`, `createSnapModifier`, `applyModifiers`.
- **Sensors & constraints (`@chr33s/effected-dnd/sensors`)**: `PointerSensor`, `MouseSensor`, `TouchSensor`, `KeyboardSensor`, `evaluateActivation` (distance, directional tolerance, delay + tolerance), `sortableKeyboardCoordinates`, `gridKeyboardCoordinates`, `multiContainerKeyboardCoordinates`.
- **Sorting strategies (`@chr33s/effected-dnd/strategies`)**: `verticalListSortingStrategy`, `horizontalListSortingStrategy`, `rectSortingStrategy`, `rectSwappingStrategy`, `defaultAnimateLayoutChanges`, `defaultDropAnimation`.
- **Auto-scroll & virtualization (`@chr33s/effected-dnd`)**: `computeAutoScroll`, `computeVirtualWindow`, `virtualSlotAt`, `applyScrollCompensation`.
- **Schemas (`@chr33s/effected-dnd/schema`)**: Effect `Schema` definitions and codecs for items, containers, trees, rects, transforms, and drag state.
- **Styles (`@chr33s/effected-dnd/styles.css`)**: Themeable stylesheet using `--dnd-*` CSS custom properties.
