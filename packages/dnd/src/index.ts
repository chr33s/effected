// Components
export {
  Sortable,
  SortableModel,
  SortableProps,
  createSortable,
  defaultAnnouncements,
  defaultRenderItem,
  defaultScreenReaderInstructions
} from "./sortable/Sortable.ts"
export type {
  Announcements,
  CreateSortableOptions,
  HandleRenderer,
  ItemRenderContext,
  ItemRenderer
} from "./sortable/Sortable.ts"
export { SortableEvents, SortableMessage } from "./sortable/messages.ts"
export type { SortableEventType, SortableMessageType } from "./sortable/messages.ts"

export {
  DndContext,
  DndContextEvents,
  DndContextMessage,
  DndContextModel,
  DndContextProps,
  createDndContext
} from "./components/DndContext.ts"
export type {
  CreateDndContextOptions,
  DndContextEventType,
  DndContextMessageType
} from "./components/DndContext.ts"

export {
  SortableContainers,
  SortableContainersEvents,
  SortableContainersMessage,
  SortableContainersModel,
  SortableContainersProps,
  createSortableContainers
} from "./components/SortableContainers.ts"
export type {
  CreateSortableContainersOptions,
  SortableContainersEventType,
  SortableContainersMessageType
} from "./components/SortableContainers.ts"

export {
  SortableTree,
  SortableTreeEvents,
  SortableTreeMessage,
  SortableTreeModel,
  SortableTreeProps,
  createSortableTree
} from "./components/SortableTree.ts"
export type {
  CreateSortableTreeOptions,
  SortableTreeEventType,
  SortableTreeMessageType
} from "./components/SortableTree.ts"

export { renderDragOverlay } from "./components/DragOverlay.ts"
export type { RenderDragOverlayArgs } from "./components/DragOverlay.ts"
export { ScrollTo } from "./components/shared.ts"

// Shared drag session core
export {
  activateDelaySession,
  beginSettleSession,
  idleSession,
  movePointerSession,
  resetSession,
  startKeyboardSession,
  startPointerSession
} from "./domain/session.ts"
export type { MoveSessionOptions, MoveSessionResult } from "./domain/session.ts"

// Headless drag engine & geometry
export {
  DEFAULT_ACTIVATION,
  DEFAULT_STRIDE,
  filled,
  gapOf,
  idleDrag,
  isActivePhase,
  landing,
  overAt,
  overFromDelta,
  reorder,
  reorderMultiple,
  shifts,
  slotShift,
  step,
  strategyShifts
} from "./domain/drag.ts"
export { DragEvent, DragTransition } from "./domain/drag.ts"
export type { DragOptions, Outcome, Point } from "./domain/drag.ts"

export {
  applyScrollCompensation,
  containsPoint,
  distanceBetween,
  intersectionArea,
  intersectionRatio,
  rectCenter,
  rectCorners,
  transformToCss,
  translateRect,
  zeroTransform
} from "./domain/geometry.ts"

// Multi-container & tree engines
export {
  canDropInContainer,
  findItemLocation,
  idleContainersDrag,
  moveBetweenContainers,
  MultiContainerEvent,
  MultiContainerTransition,
  stepContainers
} from "./domain/containers.ts"
export type {
  ItemLocation,
  MultiContainerDragState,
  MultiContainerOptions,
  MultiContainerOutcome
} from "./domain/containers.ts"

export {
  buildTree,
  flattenTree,
  getChildCount,
  getDescendantIds,
  getProjection,
  moveTreeItem,
  removeChildrenOf
} from "./domain/tree.ts"
export type { TreeNode, TreeProjection } from "./domain/tree.ts"

// Collision detection
export {
  acceptsPayload,
  closestCenter,
  closestCorners,
  composeCollisions,
  directionBiased,
  filterAccepting,
  pointerWithin,
  rectIntersection
} from "./domain/collision.ts"
export type {
  ActiveDescriptor,
  Collision,
  CollisionArgs,
  CollisionDetection,
  DroppableContainer
} from "./domain/collision.ts"

// Modifiers
export {
  applyModifiers,
  createSnapModifier,
  restrictToFirstScrollableAncestor,
  restrictToHorizontalAxis,
  restrictToParentElement,
  restrictToVerticalAxis,
  restrictToWindowEdges,
  snapCenterToCursor
} from "./domain/modifiers.ts"
export type { Modifier, ModifierArgs } from "./domain/modifiers.ts"

// Sensors & keyboard coordinate getters
export {
  KeyboardSensor,
  MouseSensor,
  PointerSensor,
  TouchSensor,
  evaluateActivation,
  gridKeyboardCoordinates,
  matchSensor,
  multiContainerKeyboardCoordinates,
  sortableKeyboardCoordinates
} from "./domain/sensors.ts"
export type {
  ActivationConstraint,
  ActivationStatus,
  AxisConstraint,
  DelayConstraint,
  DistanceConstraint,
  KeyboardCoordinateArgs,
  KeyboardCoordinateGetter,
  KeyboardCoordinateTarget,
  KeyboardSensorOptions,
  PointerSensorOptions,
  SensorDescriptor,
  SensorStartInput,
  SensorType,
  TouchSensorOptions
} from "./domain/sensors.ts"

// Sorting strategies & animations
export {
  defaultAnimateLayoutChanges,
  defaultDropAnimation,
  horizontalListSortingStrategy,
  rectSortingStrategy,
  rectSwappingStrategy,
  verticalListSortingStrategy
} from "./domain/strategies.ts"
export type {
  AnimateLayoutChanges,
  AnimateLayoutChangesArgs,
  DropAnimationConfig,
  SortingStrategy,
  SortingStrategyArgs
} from "./domain/strategies.ts"

// Auto-scroll & virtualization
export { computeAutoScroll, computeVirtualWindow, virtualSlotAt } from "./domain/autoscroll.ts"
export type {
  AutoScrollOptions,
  ScrollContainerState,
  VirtualWindow,
  VirtualizeOptions
} from "./domain/autoscroll.ts"

// Effect Schemas
export {
  AxisSchema,
  ContainerSchema,
  DataMapSchema,
  DndItemSchema,
  DragSessionSchema,
  DragStateSchema,
  DraggableItemSchema,
  DroppableZoneSchema,
  FeedbackModeSchema,
  MeasuringStrategySchema,
  PhaseSchema,
  PointSchema,
  RectSchema,
  ScrollOffsetSchema,
  SlotSchema,
  SortableItemSchema,
  TransformSchema,
  TreeItemSchema,
  decodeContainers,
  decodeSortableItems,
  decodeTreeItems,
  encodeContainers,
  encodeSortableItems,
  encodeTreeItems
} from "./domain/schema.ts"
export type {
  Axis,
  Container,
  DataMap,
  DndItem,
  DragSession,
  DragState,
  DraggableItem,
  DroppableZone,
  FeedbackMode,
  MeasuringStrategy,
  Phase,
  Rect,
  ScrollOffset,
  Slot,
  SortableItem,
  Transform,
  TreeItem
} from "./domain/schema.ts"
