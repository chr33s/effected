import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  KeyboardSensor,
  MouseSensor,
  PointerSensor,
  TouchSensor,
  computeAutoScroll,
  computeVirtualWindow,
  defaultAnimateLayoutChanges,
  evaluateActivation,
  gridKeyboardCoordinates,
  horizontalListSortingStrategy,
  matchSensor,
  multiContainerKeyboardCoordinates,
  rectSortingStrategy,
  rectSwappingStrategy,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
  virtualSlotAt
} from "../src/index.ts"
import type { Rect } from "../src/index.ts"

describe("sensors and activation constraints", () => {
  it("evaluates Euclidean, directional, and delay constraints", () => {
    assert.equal(evaluateActivation({ distance: 5 }, { x: 3, y: 3 }, 0), "pending")
    assert.equal(evaluateActivation({ distance: 5 }, { x: 3, y: 4 }, 0), "activated")

    assert.equal(
      evaluateActivation({ distance: { y: 10 }, tolerance: { x: 4 } }, { x: 2, y: 5 }, 0),
      "pending"
    )
    assert.equal(
      evaluateActivation({ distance: { y: 10 }, tolerance: { x: 4 } }, { x: 5, y: 5 }, 0),
      "aborted"
    )
    assert.equal(
      evaluateActivation({ distance: { y: 10 }, tolerance: { x: 4 } }, { x: 2, y: 10 }, 0),
      "activated"
    )

    assert.equal(evaluateActivation({ delay: 250, tolerance: 5 }, { x: 1, y: 1 }, 100), "pending")
    assert.equal(evaluateActivation({ delay: 250, tolerance: 5 }, { x: 1, y: 1 }, 250), "activated")
    assert.equal(evaluateActivation({ delay: 250, tolerance: 5 }, { x: 6, y: 0 }, 100), "aborted")
  })

  it("matches built-in sensors and computes keyboard coordinates", () => {
    const sensors = [MouseSensor(), TouchSensor(), PointerSensor(), KeyboardSensor()]
    assert.equal(matchSensor(sensors, { pointerType: "mouse", button: 0 })?.type, "mouse")
    assert.equal(matchSensor(sensors, { pointerType: "touch" })?.type, "touch")
    assert.equal(matchSensor(sensors, { pointerType: "keyboard" })?.type, "keyboard")

    const gridRects: ReadonlyArray<Rect> = [
      { top: 0, left: 0, width: 100, height: 100 },
      { top: 0, left: 110, width: 100, height: 100 },
      { top: 110, left: 0, width: 100, height: 100 },
      { top: 110, left: 110, width: 100, height: 100 }
    ]

    assert.deepEqual(
      gridKeyboardCoordinates({
        key: "ArrowRight",
        activeIndex: 0,
        overIndex: 0,
        rects: gridRects,
        axis: "both"
      }),
      { overIndex: 1 }
    )
    assert.deepEqual(
      gridKeyboardCoordinates({
        key: "ArrowDown",
        activeIndex: 0,
        overIndex: 0,
        rects: gridRects,
        axis: "both"
      }),
      { overIndex: 2 }
    )

    assert.deepEqual(
      sortableKeyboardCoordinates({
        key: "End",
        activeIndex: 0,
        overIndex: 0,
        rects: gridRects,
        axis: "vertical"
      }),
      { overIndex: 3 }
    )

    assert.deepEqual(
      multiContainerKeyboardCoordinates({
        key: "ArrowRight",
        activeIndex: 0,
        overIndex: 1,
        rects: gridRects,
        axis: "vertical",
        containerId: "todo",
        containerIds: ["todo", "doing", "done"]
      }),
      { overIndex: 1, containerId: "doing" }
    )
  })

  it("swaps left and right in a right-to-left list and stops at either end", () => {
    const horizontal = { activeIndex: 1, overIndex: 1, rects: [], count: 3 } as const
    assert.deepEqual(
      sortableKeyboardCoordinates({ ...horizontal, key: "ArrowLeft", axis: "horizontal" }),
      { overIndex: 0 }
    )
    assert.deepEqual(
      sortableKeyboardCoordinates({
        ...horizontal,
        key: "ArrowLeft",
        axis: "horizontal",
        rtl: true
      }),
      { overIndex: 2 }
    )
    assert.deepEqual(
      sortableKeyboardCoordinates({ ...horizontal, key: "Home", axis: "horizontal" }),
      { overIndex: 0 }
    )
    // No wrap past the end, and keys of the other axis don't move.
    assert.deepEqual(
      sortableKeyboardCoordinates({
        ...horizontal,
        overIndex: 2,
        key: "ArrowRight",
        axis: "horizontal"
      }),
      { overIndex: 2 }
    )
    assert.equal(
      sortableKeyboardCoordinates({ ...horizontal, key: "ArrowDown", axis: "horizontal" }),
      undefined
    )
    assert.deepEqual(sortableKeyboardCoordinates({ ...horizontal, key: "ArrowUp", axis: "both" }), {
      overIndex: 0
    })

    const columns = {
      activeIndex: 0,
      overIndex: 0,
      rects: [],
      axis: "vertical",
      containerId: "doing",
      containerIds: ["todo", "doing", "done"]
    } as const
    assert.deepEqual(
      multiContainerKeyboardCoordinates({ ...columns, key: "ArrowLeft", rtl: true }),
      {
        overIndex: 0,
        containerId: "done"
      }
    )
    assert.equal(
      multiContainerKeyboardCoordinates({ ...columns, containerId: "done", key: "ArrowRight" }),
      undefined
    )
  })
})

describe("sorting strategies", () => {
  it("computes vertical, horizontal, 2D grid reflow, and swap transforms", () => {
    const vRects: ReadonlyArray<Rect> = [
      { top: 0, left: 0, width: 200, height: 40 },
      { top: 48, left: 0, width: 200, height: 80 }
    ]
    assert.equal(
      verticalListSortingStrategy({
        rects: vRects,
        activeIndex: 0,
        overIndex: 1,
        index: 0,
        activeNodeRect: vRects[0]!
      })?.y,
      88
    )
    assert.equal(
      verticalListSortingStrategy({
        rects: vRects,
        activeIndex: 0,
        overIndex: 1,
        index: 1,
        activeNodeRect: vRects[0]!
      })?.y,
      -48
    )

    const hRects: ReadonlyArray<Rect> = [
      { top: 0, left: 0, width: 60, height: 40 },
      { top: 0, left: 70, width: 100, height: 40 }
    ]
    assert.equal(
      horizontalListSortingStrategy({
        rects: hRects,
        activeIndex: 0,
        overIndex: 1,
        index: 0,
        activeNodeRect: hRects[0]!
      })?.x,
      110
    )

    const gridRects: ReadonlyArray<Rect> = [
      { top: 0, left: 0, width: 100, height: 100 },
      { top: 0, left: 110, width: 100, height: 100 },
      { top: 110, left: 0, width: 100, height: 100 }
    ]
    assert.deepEqual(
      rectSortingStrategy({
        rects: gridRects,
        activeIndex: 0,
        overIndex: 2,
        index: 0,
        activeNodeRect: gridRects[0]!
      }),
      { x: 0, y: 110, scaleX: 1, scaleY: 1 }
    )
    assert.deepEqual(
      rectSortingStrategy({
        rects: gridRects,
        activeIndex: 0,
        overIndex: 2,
        index: 2,
        activeNodeRect: gridRects[0]!
      }),
      { x: 110, y: -110, scaleX: 1, scaleY: 1 }
    )

    assert.deepEqual(
      rectSwappingStrategy({
        rects: gridRects,
        activeIndex: 0,
        overIndex: 2,
        index: 1,
        activeNodeRect: gridRects[0]!
      }),
      { x: 0, y: 0, scaleX: 1, scaleY: 1 }
    )
    assert.equal(
      defaultAnimateLayoutChanges({
        index: 0,
        wasDragging: false,
        isDragging: false,
        isSorting: true
      }),
      true
    )
  })
})

describe("auto-scroll and virtualization", () => {
  it("computes edge-triggered auto-scroll deltas within scroll bounds", () => {
    const delta = computeAutoScroll(
      { x: 100, y: 195 },
      {
        rect: { top: 0, left: 0, width: 300, height: 200 },
        scrollLeft: 0,
        scrollTop: 50,
        scrollWidth: 300,
        scrollHeight: 800
      },
      16.667
    )
    assert.equal(delta.x, 0)
    assert.ok(delta.y > 0)

    const clamped = computeAutoScroll(
      { x: 100, y: 5 },
      {
        rect: { top: 0, left: 0, width: 300, height: 200 },
        scrollLeft: 0,
        scrollTop: 0,
        scrollWidth: 300,
        scrollHeight: 800
      },
      16.667
    )
    assert.equal(clamped.y, 0)
  })

  it("computes virtual window slice and slot geometry", () => {
    const win = computeVirtualWindow(250, 1000, {
      itemHeight: 50,
      viewportHeight: 200,
      overscan: 2
    })
    assert.deepEqual(win, {
      startIndex: 3,
      endIndex: 11,
      offsetTop: 150,
      totalHeight: 50_000
    })

    assert.deepEqual(virtualSlotAt(6, 50, { top: 0, left: 10, width: 300 }, 250), {
      top: 50,
      left: 10,
      width: 300,
      height: 50
    })

    // Partially scrolled viewport includes the trailing partially visible row even with overscan 0
    const partial = computeVirtualWindow(25, 10, {
      itemHeight: 50,
      viewportHeight: 100,
      overscan: 0
    })
    assert.deepEqual(partial, { startIndex: 0, endIndex: 3, offsetTop: 0, totalHeight: 500 })

    // Negative viewportHeight / overscan never invert the window
    const clamped = computeVirtualWindow(0, 10, {
      itemHeight: 50,
      viewportHeight: -10,
      overscan: -2
    })
    assert.ok(clamped.startIndex <= clamped.endIndex)
  })

  it("respects rtl in unmeasured gridKeyboardCoordinates fallback", () => {
    const ltr = gridKeyboardCoordinates({
      key: "ArrowRight",
      activeIndex: 1,
      overIndex: 1,
      rects: [],
      axis: "both",
      count: 4,
      rtl: false
    })
    const rtl = gridKeyboardCoordinates({
      key: "ArrowRight",
      activeIndex: 1,
      overIndex: 1,
      rects: [],
      axis: "both",
      count: 4,
      rtl: true
    })
    assert.equal(ltr?.overIndex, 2)
    assert.equal(rtl?.overIndex, 0)
  })
})
