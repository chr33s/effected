import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  applyModifiers,
  closestCenter,
  closestCorners,
  composeCollisions,
  createSnapModifier,
  directionBiased,
  filterAccepting,
  pointerWithin,
  rectIntersection,
  restrictToFirstScrollableAncestor,
  restrictToHorizontalAxis,
  restrictToParentElement,
  restrictToVerticalAxis,
  restrictToWindowEdges,
  snapCenterToCursor,
  zeroTransform
} from "../src/index.ts"
import type { DroppableContainer, Rect } from "../src/index.ts"

const activeRect: Rect = { top: 0, left: 0, width: 100, height: 50 }

const containers: ReadonlyArray<DroppableContainer> = [
  { id: "a", rect: { top: 0, left: 0, width: 100, height: 50 }, accepts: ["card"] },
  { id: "b", rect: { top: 60, left: 0, width: 100, height: 50 }, accepts: ["note"] },
  { id: "c", rect: { top: 120, left: 0, width: 100, height: 50 }, disabled: true },
  { id: "d", rect: { top: 180, left: 0, width: 100, height: 50 } }
]

describe("collision detection", () => {
  it("filterAccepting enforces disabled and accepts rules", () => {
    const cardHits = filterAccepting(
      { id: "x", rect: activeRect, data: { type: "card" } },
      containers
    )
    assert.deepEqual(
      cardHits.map((c) => c.id),
      ["a", "d"]
    )

    const untypedHits = filterAccepting({ id: "x", rect: activeRect }, containers)
    assert.deepEqual(
      untypedHits.map((c) => c.id),
      ["d"]
    )
  })

  it("supports closestCenter, closestCorners, rectIntersection, pointerWithin, directionBiased, and composeCollisions", () => {
    const simple: ReadonlyArray<DroppableContainer> = [
      { id: "top", rect: { top: 0, left: 0, width: 100, height: 40 } },
      { id: "mid", rect: { top: 50, left: 0, width: 100, height: 40 } },
      { id: "bot", rect: { top: 100, left: 0, width: 100, height: 40 } }
    ]

    const centerHits = closestCenter({
      active: { id: "active", rect: activeRect },
      collisionRect: { top: 55, left: 0, width: 100, height: 40 },
      droppableContainers: simple,
      pointerCoordinates: null
    })
    assert.equal(centerHits[0]?.id, "mid")

    const cornerHits = closestCorners({
      active: { id: "active", rect: activeRect },
      collisionRect: { top: 96, left: 0, width: 100, height: 40 },
      droppableContainers: simple,
      pointerCoordinates: null
    })
    assert.equal(cornerHits[0]?.id, "bot")

    const overlapHits = rectIntersection({
      active: { id: "active", rect: activeRect },
      collisionRect: { top: 48, left: 0, width: 100, height: 40 },
      droppableContainers: simple,
      pointerCoordinates: null
    })
    assert.equal(overlapHits[0]?.id, "mid")

    const pointerHits = pointerWithin({
      active: { id: "active", rect: activeRect },
      collisionRect: activeRect,
      droppableContainers: simple,
      pointerCoordinates: { x: 20, y: 115 }
    })
    assert.equal(pointerHits[0]?.id, "bot")

    const biased = directionBiased({
      active: { id: "active", rect: { top: 50, left: 0, width: 100, height: 40 } },
      collisionRect: { top: 50, left: 0, width: 100, height: 40 },
      droppableContainers: [
        { id: "up", rect: { top: 0, left: 0, width: 100, height: 40 } },
        { id: "down", rect: { top: 100, left: 0, width: 100, height: 40 } }
      ],
      pointerCoordinates: null,
      delta: { x: 0, y: 20 }
    })
    assert.equal(biased[0]?.id, "down")

    const composed = composeCollisions(
      pointerWithin,
      closestCenter
    )({
      active: { id: "active", rect: activeRect },
      collisionRect: { top: 102, left: 0, width: 100, height: 40 },
      droppableContainers: simple,
      pointerCoordinates: { x: 500, y: 500 }
    })
    assert.equal(composed[0]?.id, "bot")
  })
})

describe("modifiers", () => {
  const baseArgs = {
    transform: { ...zeroTransform, x: 137, y: -43 },
    activeRect: { top: 50, left: 50, width: 60, height: 40 },
    containerRect: { top: 0, left: 0, width: 200, height: 150 },
    windowRect: { top: 0, left: 0, width: 300, height: 300 },
    scrollableRect: { top: 10, left: 10, width: 160, height: 120 },
    pointerCoordinates: { x: 100, y: 100 },
    activeId: "item-1",
    overId: "item-2"
  }

  it("restricts axes, clamps to parent/window/scrollable bounds, snaps to grid and cursor", () => {
    assert.deepEqual(restrictToVerticalAxis(baseArgs), { x: 0, y: -43, scaleX: 1, scaleY: 1 })
    assert.deepEqual(restrictToHorizontalAxis(baseArgs), { x: 137, y: 0, scaleX: 1, scaleY: 1 })

    const parentClamped = restrictToParentElement(baseArgs)
    assert.equal(parentClamped.x, 90)
    assert.equal(parentClamped.y, -43)

    const windowClamped = restrictToWindowEdges({
      ...baseArgs,
      transform: { ...zeroTransform, x: 500, y: -200 }
    })
    assert.equal(windowClamped.x, 190)
    assert.equal(windowClamped.y, -50)

    const scrollClamped = restrictToFirstScrollableAncestor({
      ...baseArgs,
      transform: { ...zeroTransform, x: -100, y: 100 }
    })
    assert.equal(scrollClamped.x, -40)
    assert.equal(scrollClamped.y, 40)

    const snapped = createSnapModifier({ x: 25, y: 10 })(baseArgs)
    assert.equal(snapped.x, 125)
    assert.equal(snapped.y, -40)

    const centered = snapCenterToCursor({
      ...baseArgs,
      transform: zeroTransform
    })
    assert.equal(centered.x, 20)
    assert.equal(centered.y, 30)

    const centeredMoved = snapCenterToCursor({
      ...baseArgs,
      transform: { ...zeroTransform, x: 45, y: -15 }
    })
    assert.equal(centeredMoved.x, 20)
    assert.equal(centeredMoved.y, 30)

    const composed = applyModifiers(
      [restrictToVerticalAxis, createSnapModifier(10), restrictToParentElement],
      baseArgs
    )
    assert.equal(composed.x, 0)
    assert.equal(composed.y, -40)
  })
})
