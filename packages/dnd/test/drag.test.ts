import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Predicate, Schema } from "effect"
import {
  DEFAULT_ACTIVATION,
  DEFAULT_STRIDE,
  DragStateSchema,
  applyScrollCompensation,
  createSnapModifier,
  decodeSortableItems,
  encodeSortableItems,
  filled,
  gapOf,
  idleDrag,
  idleSession,
  isActivePhase,
  landing,
  movePointerSession,
  overAt,
  overFromDelta,
  pointerWithin,
  rectSortingStrategy,
  reorder,
  reorderMultiple,
  shifts,
  slotShift,
  startPointerSession,
  step,
  strategyShifts
} from "../src/index.ts"
import { DragEvent, DragTransition } from "../src/domain/drag.ts"
import type { DragState, Slot } from "../src/index.ts"

const items = ["a", "b", "c", "d"]

const verticalSlots: ReadonlyArray<Slot> = [
  { top: 0, left: 8, width: 200, height: 40 },
  { top: 48, left: 8, width: 200, height: 80 },
  { top: 136, left: 8, width: 200, height: 40 }
]

const horizontalSlots: ReadonlyArray<Slot> = [
  { top: 8, left: 0, width: 60, height: 40 },
  { top: 8, left: 72, width: 100, height: 40 },
  { top: 8, left: 184, width: 60, height: 40 }
]

describe("drag geometry", () => {
  it("slotShift moves the held row to the gap and slides the rows between", () => {
    assert.deepEqual(
      [0, 1, 2, 3].map((index) => slotShift(index, 0, 2)),
      [2, -1, -1, 0]
    )
    assert.deepEqual(
      [0, 1, 2, 3].map((index) => slotShift(index, 3, 1)),
      [0, 1, 1, -2]
    )
    assert.deepEqual(
      [0, 1, 2, 3].map((index) => slotShift(index, 1, 1)),
      [0, 0, 0, 0]
    )
  })

  it("reorder and reorderMultiple move single or multiple items cleanly", () => {
    assert.deepEqual(reorder(items, 0, 2), ["b", "c", "a", "d"])
    assert.deepEqual(reorder(items, 3, 1), ["a", "d", "b", "c"])
    assert.equal(reorder(items, 1, 1), items)
    assert.equal(reorder(items, -1, 2), items)
    assert.equal(reorder(items, 0, 99), items)

    assert.deepEqual(reorderMultiple(items, [0, 1], 0, 3), ["c", "d", "a", "b"])
    assert.deepEqual(reorderMultiple(items, [0, 2], 0, 3), ["b", "d", "a", "c"])
    assert.deepEqual(reorderMultiple(items, [2, 3], 2, 0), ["c", "d", "a", "b"])
  })

  it("measured vertical rows repack around the gap", () => {
    assert.equal(gapOf(verticalSlots), 8)
    assert.equal(overAt(verticalSlots, 0, 50), 0)
    assert.equal(overAt(verticalSlots, 0, 80), 1)
    assert.equal(overAt(verticalSlots, 0, 160), 2)
    assert.equal(overAt(verticalSlots, 2, -140), 0)
    assert.deepEqual(shifts(verticalSlots, 0, 1), [88, -48, 0])
    assert.deepEqual(landing(verticalSlots, 0, 1), { x: 0, y: 88 })
  })

  it("measured horizontal rows repack around the gap", () => {
    assert.equal(gapOf(horizontalSlots, "horizontal"), 12)
    assert.equal(overAt(horizontalSlots, 0, 40, "horizontal"), 0)
    assert.equal(overAt(horizontalSlots, 0, 100, "horizontal"), 1)
    assert.equal(overAt(horizontalSlots, 0, 200, "horizontal"), 2)
    assert.equal(overAt(horizontalSlots, 2, -190, "horizontal"), 0)
    assert.deepEqual(shifts(horizontalSlots, 0, 1, "horizontal"), [112, -72, 0])
    assert.deepEqual(landing(horizontalSlots, 0, 1, { axis: "horizontal" }), { x: 112, y: 0 })
  })

  it("handles empty and single-element edge cases safely", () => {
    assert.equal(overFromDelta(0, 100, 0), 0)
    assert.equal(overFromDelta(1, 100, 3, 0), 1)
    assert.equal(gapOf([]), 0)
    assert.equal(gapOf([verticalSlots[0]!]), 0)
    assert.equal(filled([]), undefined)
    assert.equal(isActivePhase("idle"), false)
    assert.equal(isActivePhase("pressed"), false)
    assert.equal(isActivePhase("dragging"), true)
    assert.equal(isActivePhase("dropping"), true)
    assert.equal(isActivePhase("restoring"), true)
  })

  it("compensates rects for accumulated scroll delta", () => {
    const compensated = applyScrollCompensation(
      { top: 200, left: 50, width: 100, height: 40 },
      { left: 0, top: 100 },
      { left: 10, top: 160 }
    )
    assert.deepEqual(compensated, { top: 140, left: 40, width: 100, height: 40 })
  })
})

describe("drag state machine", () => {
  it("stays pressed until pointer travel clears the activation distance", () => {
    const pressed = step(items, idleDrag, DragEvent.Pressed({ index: 1, x: 10, y: 20 }))
    assert.equal(pressed.drag.phase, "pressed")
    assert.equal(pressed.followUp, "measure")
    assert.deepEqual(pressed.transitions, [DragTransition.Pending({ index: 1, sensor: "pointer" })])

    const held = step(items, pressed.drag, DragEvent.Moved({ x: 12, y: 22 }))
    assert.equal(held.drag, pressed.drag)
    assert.deepEqual(held.transitions, [])

    const dragging = step(
      items,
      pressed.drag,
      DragEvent.Moved({
        x: 10 + DEFAULT_ACTIVATION,
        y: 20 + DEFAULT_ACTIVATION
      })
    )
    assert.equal(dragging.drag.phase, "dragging")
    assert.equal(dragging.drag.over, overFromDelta(1, DEFAULT_ACTIVATION, items.length))
    assert.deepEqual(dragging.transitions, [DragTransition.Started({ index: 1, input: "pointer" })])
  })

  it("emits Aborted on release before activation, tolerance breach, and onBeforeDragStart false", () => {
    const blocked = step(items, idleDrag, DragEvent.Pressed({ index: 0, x: 0, y: 0 }), {
      onBeforeDragStart: () => false
    })
    assert.equal(blocked.drag, idleDrag)
    assert.deepEqual(blocked.transitions, [
      DragTransition.Aborted({ index: 0, reason: "beforeDragStart" })
    ])

    const pressed = step(items, idleDrag, DragEvent.Pressed({ index: 0, x: 0, y: 0 }))
    const releasedEarly = step(items, pressed.drag, DragEvent.Released())
    assert.equal(releasedEarly.drag.phase, "idle")
    assert.deepEqual(releasedEarly.transitions, [
      DragTransition.Aborted({ index: 0, reason: "released" })
    ])

    const tooMuchCrossAxis = step(items, pressed.drag, DragEvent.Moved({ x: 10, y: 2 }), {
      activationConstraint: { distance: { y: 15 }, tolerance: { x: 5 } }
    })
    assert.equal(tooMuchCrossAxis.drag.phase, "idle")
    assert.deepEqual(tooMuchCrossAxis.transitions, [
      DragTransition.Aborted({ index: 0, reason: "tolerance" })
    ])
  })

  it("activates via DelayElapsed for delay-based sensors", () => {
    const pressed = step(
      items,
      idleDrag,
      DragEvent.Pressed({
        index: 1,
        x: 10,
        y: 20,
        pointerType: "touch"
      })
    )
    const staleDelay = step(
      items,
      pressed.drag,
      DragEvent.DelayElapsed({
        epoch: pressed.drag.epoch - 1
      })
    )
    assert.equal(staleDelay.drag.phase, "pressed")

    const active = step(
      items,
      pressed.drag,
      DragEvent.DelayElapsed({
        epoch: pressed.drag.epoch
      })
    )
    assert.equal(active.drag.phase, "dragging")
    assert.deepEqual(active.transitions, [DragTransition.Started({ index: 1, input: "pointer" })])
  })

  it("supports custom activationDistance, lockAxis, modifiers, and collisionDetection", () => {
    const pressed = step(items, idleDrag, DragEvent.Pressed({ index: 0, x: 0, y: 0 }))
    const notYet = step(items, pressed.drag, DragEvent.Moved({ x: 5, y: 5 }), {
      activationDistance: 10,
      lockAxis: true
    })
    assert.equal(notYet.drag.phase, "pressed")

    const lockedVertical = step(items, pressed.drag, DragEvent.Moved({ x: 25, y: 30 }), {
      activationDistance: 10,
      lockAxis: true,
      axis: "vertical"
    })
    assert.equal(lockedVertical.drag.phase, "dragging")
    assert.equal(lockedVertical.drag.x, 0)
    assert.equal(lockedVertical.drag.y, 30)

    const snapped = step(
      items.slice(0, 3),
      { ...idleDrag, phase: "dragging", pointer: true, from: 0, over: 0, slots: verticalSlots },
      DragEvent.Moved({ x: 14, y: 82 }),
      { modifiers: [createSnapModifier(20)], collisionDetection: pointerWithin }
    )
    assert.equal(snapped.drag.x, 20)
    assert.equal(snapped.drag.y, 80)
    assert.equal(snapped.drag.over, 1)
  })

  it("replaces fallback stride with measurements once every row has reported", () => {
    const subset = items.slice(0, 3)
    const pressed = step(subset, idleDrag, DragEvent.Pressed({ index: 0, x: 0, y: 0 }))
    const moved = step(subset, pressed.drag, DragEvent.Moved({ x: 0, y: 100 }))
    assert.equal(moved.drag.over, overFromDelta(0, 100, 3))
    assert.deepEqual(moved.transitions, [
      DragTransition.Started({ index: 0, input: "pointer" }),
      DragTransition.Moved({ from: 0, over: 2 })
    ])

    let drag = moved.drag
    let lastTransitions: ReadonlyArray<DragTransition> = moved.transitions
    for (const [index, slot] of verticalSlots.entries()) {
      const next = step(
        subset,
        drag,
        DragEvent.Measured({
          epoch: drag.epoch,
          index,
          rect: slot
        })
      )
      drag = next.drag
      lastTransitions = next.transitions
    }

    assert.ok(filled(drag.slots))
    assert.equal(drag.over, 1)
    assert.equal(drag.y, 100)
    assert.deepEqual(lastTransitions, [DragTransition.Moved({ from: 0, over: 1 })])
  })

  it("eases onto the measured slot on release, then commits on settle", () => {
    const subset = items.slice(0, 3)
    const drag: DragState = {
      ...idleDrag,
      phase: "dragging",
      pointer: true,
      from: 0,
      over: 1,
      y: 90,
      slots: verticalSlots
    }
    const dropping = step(subset, drag, DragEvent.Released())
    assert.equal(dropping.drag.phase, "dropping")
    assert.equal(dropping.followUp, "settle")
    assert.equal(dropping.drag.y, 88)
    assert.equal(dropping.drag.x, 0)
    assert.deepEqual(dropping.transitions, [])

    const done = step(subset, dropping.drag, DragEvent.Settled())
    assert.deepEqual(done.items, ["b", "a", "c"])
    assert.equal(done.drag.phase, "idle")
    assert.deepEqual(done.transitions, [
      DragTransition.Dropped({ from: 0, to: 1, moved: true, pointer: true })
    ])
  })

  it("falls back to stride when measurements have not arrived", () => {
    const drag: DragState = {
      ...idleDrag,
      phase: "dragging",
      pointer: true,
      from: 0,
      over: 2,
      y: DEFAULT_STRIDE * 2
    }
    const dropping = step(items, drag, DragEvent.Released())
    assert.equal(dropping.drag.y, DEFAULT_STRIDE * 2)

    const custom = step(items, drag, DragEvent.Released(), { fallbackStride: 40 })
    assert.equal(custom.drag.y, 80)
  })

  it("commits immediately on release when reduceMotion is true (single and batch)", () => {
    const drag: DragState = { ...idleDrag, phase: "dragging", pointer: true, from: 1, over: 0 }
    const done = step(items, drag, DragEvent.Released(), { reduceMotion: true })
    assert.deepEqual(done.items, ["b", "a", "c", "d"])
    assert.equal(done.drag.phase, "idle")
    assert.deepEqual(done.transitions, [
      DragTransition.Dropped({ from: 1, to: 0, moved: true, pointer: true })
    ])

    const batchDrag: DragState = {
      ...idleDrag,
      phase: "dragging",
      pointer: true,
      from: 0,
      over: 3
    }
    const batchDone = step(items, batchDrag, DragEvent.Released(), {
      reduceMotion: true,
      selectedIndices: [0, 1]
    })
    assert.deepEqual(batchDone.items, ["c", "d", "a", "b"])
  })

  it("supports Scrolled compensation, SyncedItems, and Jumped with custom strategy", () => {
    const subset = items.slice(0, 3)
    const dragging: DragState = {
      ...idleDrag,
      phase: "dragging",
      pointer: true,
      from: 0,
      over: 0,
      y: 20,
      slots: verticalSlots
    }
    const scrolled = step(subset, dragging, DragEvent.Scrolled({ scrollLeft: 0, scrollTop: 70 }))
    assert.equal(scrolled.drag.over, 1)
    assert.deepEqual(scrolled.transitions, [DragTransition.Moved({ from: 0, over: 1 })])

    const jumped = step(
      subset,
      { ...idleDrag, phase: "dragging", pointer: false, from: 0, over: 0, slots: verticalSlots },
      DragEvent.Jumped({ over: 2 }),
      { axis: "both", strategy: rectSortingStrategy }
    )
    assert.equal(jumped.drag.over, 2)
    assert.equal(jumped.drag.y, 136)

    const synced = step(subset, idleDrag, DragEvent.SyncedItems({ items: ["x", "y"] }))
    assert.deepEqual(synced.items, ["x", "y"])
  })

  it("eases back on cancel and does not commit on settle", () => {
    const subset = items.slice(0, 3)
    const drag: DragState = {
      ...idleDrag,
      phase: "dragging",
      pointer: true,
      from: 0,
      over: 2,
      y: 40,
      slots: verticalSlots
    }
    const restoring = step(subset, drag, DragEvent.Cancelled())
    assert.equal(restoring.drag.phase, "restoring")
    assert.equal(restoring.drag.over, 0)
    assert.equal(restoring.drag.y, 0)
    assert.equal(restoring.followUp, "settle")
    assert.deepEqual(restoring.transitions, [DragTransition.Cancelled({ index: 0 })])

    const done = step(subset, restoring.drag, DragEvent.Settled())
    assert.deepEqual(done.items, subset)
    assert.equal(done.drag.phase, "idle")
    assert.deepEqual(done.transitions, [])
  })

  it("cancels an in-flight drop animation without committing", () => {
    const subset = items.slice(0, 3)
    const dropping: DragState = {
      ...idleDrag,
      phase: "dropping",
      pointer: true,
      from: 0,
      over: 1,
      y: 88,
      slots: verticalSlots
    }
    const restoring = step(subset, dropping, DragEvent.Cancelled())
    assert.equal(restoring.drag.phase, "restoring")
    assert.equal(restoring.drag.over, 0)
    assert.equal(restoring.drag.y, 0)
    assert.deepEqual(restoring.transitions, [DragTransition.Cancelled({ index: 0 })])

    const done = step(subset, restoring.drag, DragEvent.Settled())
    assert.deepEqual(done.items, subset)
  })

  it("ignores stale or missing measurements", () => {
    const first = step(items, idleDrag, DragEvent.Pressed({ index: 0, x: 0, y: 0 }))
    const missing = step(
      items,
      first.drag,
      DragEvent.Measured({
        epoch: first.drag.epoch,
        index: 0,
        rect: null
      })
    )
    assert.equal(missing.drag, first.drag)

    const cancelled = step(items, first.drag, DragEvent.Cancelled())
    const second = step(items, cancelled.drag, DragEvent.Pressed({ index: 1, x: 4, y: 4 }))
    const stale = step(
      items,
      second.drag,
      DragEvent.Measured({
        epoch: first.drag.epoch,
        index: 0,
        rect: { top: 0, left: 0, width: 10, height: 10 }
      })
    )
    assert.equal(stale.drag, second.drag)
  })

  it("supports keyboard pickup, measured nudging, and ignores stray pointer releases", () => {
    const subset = items.slice(0, 3)
    const picked = step(subset, idleDrag, DragEvent.Picked({ index: 0 }))
    assert.equal(picked.drag.phase, "dragging")
    assert.equal(picked.drag.pointer, false)
    assert.deepEqual(picked.transitions, [DragTransition.Started({ index: 0, input: "keyboard" })])

    const afterRelease = step(subset, picked.drag, DragEvent.Released())
    assert.equal(afterRelease.drag, picked.drag)

    const measured = verticalSlots.reduce(
      (drag, slot, index) =>
        step(
          subset,
          drag,
          DragEvent.Measured({
            epoch: drag.epoch,
            index,
            rect: slot
          })
        ).drag,
      picked.drag
    )

    const nudged = step(subset, measured, DragEvent.Nudged({ delta: 1 }))
    assert.equal(nudged.drag.over, 1)
    assert.equal(nudged.drag.y, 88)
    assert.deepEqual(nudged.transitions, [DragTransition.Moved({ from: 0, over: 1 })])

    const dropping = step(subset, nudged.drag, DragEvent.Picked({ index: 0 }))
    assert.equal(dropping.drag.phase, "dropping")
    assert.equal(dropping.drag.y, 88)
  })

  it("blocks starting a drag when disabled", () => {
    const pressed = step(items, idleDrag, DragEvent.Pressed({ index: 0, x: 0, y: 0 }), {
      disabled: true
    })
    assert.equal(pressed.drag, idleDrag)

    const picked = step(items, idleDrag, DragEvent.Picked({ index: 0 }), { disabled: true })
    assert.equal(picked.drag, idleDrag)
  })

  it("supports measuringStrategy whileDragging and shared drag session helpers", () => {
    const pressed = step(items, idleDrag, DragEvent.Pressed({ index: 0, x: 0, y: 0 }))
    const movedDefault = step(items, pressed.drag, DragEvent.Moved({ x: 0, y: 20 }))
    assert.equal(movedDefault.followUp, undefined)

    const movedLive = step(items, pressed.drag, DragEvent.Moved({ x: 0, y: 20 }), {
      measuringStrategy: "whileDragging"
    })
    assert.equal(movedLive.followUp, "measure")

    // Second move at the same over index does not thrash with redundant measure follow-ups
    const movedSameSlot = step(items, movedLive.drag, DragEvent.Moved({ x: 0, y: 24 }), {
      measuringStrategy: "whileDragging"
    })
    assert.equal(movedSameSlot.followUp, undefined)

    // Subtracting active CSS shift prevents oscillation when re-measuring during whileDragging
    const slot0 = { top: 0, left: 0, width: 200, height: 50 }
    const slot1 = { top: 60, left: 0, width: 200, height: 50 }
    const slot2 = { top: 120, left: 0, width: 200, height: 50 }
    const slot3 = { top: 180, left: 0, width: 200, height: 50 }
    let d = step(items, idleDrag, DragEvent.Pressed({ index: 0, x: 0, y: 0 })).drag
    d = step(items, d, DragEvent.Measured({ epoch: d.epoch, index: 0, rect: slot0 })).drag
    d = step(items, d, DragEvent.Measured({ epoch: d.epoch, index: 1, rect: slot1 })).drag
    d = step(items, d, DragEvent.Measured({ epoch: d.epoch, index: 2, rect: slot2 })).drag
    d = step(items, d, DragEvent.Measured({ epoch: d.epoch, index: 3, rect: slot3 })).drag
    d = step(items, d, DragEvent.Moved({ x: 0, y: 70 }), {
      measuringStrategy: "whileDragging"
    }).drag
    assert.equal(d.over, 1)
    // Visual rect of row 1 is currently shifted up by -60 (to top: 0)
    d = step(
      items,
      d,
      DragEvent.Measured({
        epoch: d.epoch,
        index: 1,
        rect: { top: 0, left: 0, width: 200, height: 50 }
      }),
      { measuringStrategy: "whileDragging" }
    ).drag
    assert.equal(d.slots[1]?.top, 60)
    assert.equal(d.over, 1)

    const session = startPointerSession(idleSession, 10, 10)
    assert.equal(session.phase, "pressed")
    const started = movePointerSession(session, 20, 20, { activationDistance: 5 })
    assert.equal(started.status, "started")
    assert.equal(started.session.x, 10)
  })

  it("reports moved: true when gathering non-contiguous multi-select items at over === from and computes block shifts", () => {
    const picked = step(items, idleDrag, DragEvent.Picked({ index: 0, selectedIds: ["a", "c"] }), {
      selectedIndices: [0, 2]
    })
    const dropped = step(items, picked.drag, DragEvent.Picked({ index: 0 }), {
      reduceMotion: true,
      selectedIndices: [0, 2]
    })
    assert.deepEqual(dropped.items, ["a", "c", "b", "d"])
    assert.equal(dropped.transitions[0]?._tag, "Dropped")
    const first = dropped.transitions[0]
    if (first !== undefined && Predicate.isTagged(first, "Dropped")) {
      assert.equal(first.moved, true)
    }

    const boxes = [
      { top: 0, left: 0, width: 100, height: 40 },
      { top: 50, left: 0, width: 100, height: 40 },
      { top: 100, left: 0, width: 100, height: 40 }
    ]
    // Gathered block [a(0), c(2)] at start leaves item b(1) shifted down by 100px (slot 2)
    const blockShifts = strategyShifts(boxes, 0, 0, "vertical", undefined, [0, 2])
    assert.equal(blockShifts[0]?.y, 0)
    assert.equal(blockShifts[1]?.y, 50)
    assert.equal(blockShifts[2]?.y, -50)
  })
})

describe("Effect Schema codecs", () => {
  it("round-trips SortableItem arrays and DragState", () => {
    const seed = [
      { id: "one", label: "First", description: "Details", data: { type: "task" } },
      { id: "two", label: "Second", disabled: true }
    ]
    assert.deepEqual(decodeSortableItems(encodeSortableItems(seed)), seed)

    const state: DragState = {
      ...idleDrag,
      phase: "dragging",
      pointer: true,
      from: 0,
      over: 1,
      y: 64,
      slots: [verticalSlots[0]!, null, verticalSlots[2]!]
    }
    const decodeDrag = Schema.decodeUnknownSync(DragStateSchema)
    const encodeDrag = Schema.encodeSync(DragStateSchema)
    assert.deepEqual(decodeDrag(encodeDrag(state)), state)
  })
})
