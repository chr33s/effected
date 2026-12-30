import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  buildTree,
  canDropInContainer,
  decodeContainers,
  decodeTreeItems,
  encodeContainers,
  encodeTreeItems,
  findItemLocation,
  flattenTree,
  getChildCount,
  getProjection,
  idleContainersDrag,
  moveBetweenContainers,
  moveTreeItem,
  removeChildrenOf,
  stepContainers
} from "../src/index.ts"
import type { Container, TreeNode } from "../src/index.ts"
import { MultiContainerEvent } from "../src/domain/containers.ts"

const sampleContainers: ReadonlyArray<Container> = [
  {
    id: "todo",
    label: "To Do",
    accepts: ["task"],
    items: [
      { id: "t1", label: "Write tests", data: { type: "task" } },
      { id: "t2", label: "Ship feature", data: { type: "task" } }
    ]
  },
  {
    id: "done",
    label: "Done",
    accepts: ["task"],
    items: []
  },
  {
    id: "notes",
    label: "Notes",
    accepts: ["note"],
    items: []
  }
]

const sampleTree: ReadonlyArray<TreeNode> = [
  {
    id: "root-a",
    label: "Root A",
    children: [
      { id: "child-a1", label: "Child A1", children: [] },
      { id: "child-a2", label: "Child A2", children: [] }
    ]
  },
  {
    id: "root-b",
    label: "Root B",
    children: []
  }
]

describe("multi-container engine", () => {
  it("finds item locations, validates accepts, and moves across containers including empty targets", () => {
    assert.deepEqual(findItemLocation(sampleContainers, "t2"), {
      containerId: "todo",
      containerIndex: 0,
      itemIndex: 1
    })

    const task = sampleContainers[0]!.items[0]!
    assert.equal(canDropInContainer(task, sampleContainers[1]!), true)
    assert.equal(canDropInContainer(task, sampleContainers[2]!), false)

    const moved = moveBetweenContainers(sampleContainers, "todo", 0, "done", 0)
    assert.deepEqual(
      moved[0]!.items.map((i) => i.id),
      ["t2"]
    )
    assert.deepEqual(
      moved[1]!.items.map((i) => i.id),
      ["t1"]
    )

    const rejected = moveBetweenContainers(sampleContainers, "todo", 0, "notes", 0)
    assert.equal(rejected, sampleContainers)
    assert.deepEqual(decodeContainers(encodeContainers(sampleContainers)), sampleContainers)
  })

  it("steps through keyboard cross-container movement", () => {
    const picked = stepContainers(
      sampleContainers,
      idleContainersDrag,
      MultiContainerEvent.Picked({
        itemId: "t1"
      })
    )
    assert.equal(picked.drag.session.phase, "dragging")
    assert.equal(picked.drag.overContainerId, "todo")

    const crossed = stepContainers(
      sampleContainers,
      picked.drag,
      MultiContainerEvent.MovedStep({
        deltaX: 1,
        deltaY: 0
      })
    )
    assert.equal(crossed.drag.overContainerId, "done")
    assert.equal(crossed.drag.overIndex, 0)

    // Keyboard MovedStep updates session offsets when item/container rects exist
    const measuredPicked = stepContainers(
      sampleContainers,
      picked.drag,
      MultiContainerEvent.MeasuredItem({
        epoch: picked.drag.session.epoch,
        itemId: "t1",
        rect: { top: 20, left: 10, width: 100, height: 40 }
      })
    ).drag
    const measuredDone = stepContainers(
      sampleContainers,
      measuredPicked,
      MultiContainerEvent.MeasuredContainer({
        epoch: measuredPicked.session.epoch,
        containerId: "done",
        rect: { top: 20, left: 210, width: 100, height: 200 }
      })
    ).drag
    const crossedMeasured = stepContainers(
      sampleContainers,
      measuredDone,
      MultiContainerEvent.MovedStep({
        deltaX: 1,
        deltaY: 0
      })
    )
    assert.equal(crossedMeasured.drag.session.x, 200)
    assert.equal(crossedMeasured.drag.session.y, 0)

    const dropped = stepContainers(
      sampleContainers,
      crossed.drag,
      MultiContainerEvent.Picked({ itemId: "t1" }),
      { reduceMotion: true }
    )
    assert.equal(dropped.containers[0]!.items.length, 1)
    assert.equal(dropped.containers[1]!.items[0]?.id, "t1")
  })

  it("appends past the last item in a target column on pointer drag and emits Pending/Aborted", () => {
    const twoCols: ReadonlyArray<Container> = [
      {
        id: "left",
        items: [{ id: "a1", label: "A1" }]
      },
      {
        id: "right",
        items: [
          { id: "b1", label: "B1" },
          { id: "b2", label: "B2" }
        ]
      }
    ]
    const blocked = stepContainers(
      twoCols,
      idleContainersDrag,
      MultiContainerEvent.Pressed({ itemId: "a1", x: 10, y: 10 }),
      { onBeforeDragStart: () => false }
    )
    assert.equal(blocked.transitions[0]?._tag, "Aborted")

    let state = stepContainers(
      twoCols,
      idleContainersDrag,
      MultiContainerEvent.Pressed({
        itemId: "a1",
        x: 50,
        y: 25
      })
    )
    assert.equal(state.transitions[0]?._tag, "Pending")

    const epoch = state.drag.session.epoch
    state = stepContainers(
      twoCols,
      state.drag,
      MultiContainerEvent.MeasuredContainer({
        epoch,
        containerId: "left",
        rect: { top: 0, left: 0, width: 120, height: 200 }
      })
    )
    state = stepContainers(
      twoCols,
      state.drag,
      MultiContainerEvent.MeasuredContainer({
        epoch,
        containerId: "right",
        rect: { top: 0, left: 200, width: 120, height: 200 }
      })
    )
    state = stepContainers(
      twoCols,
      state.drag,
      MultiContainerEvent.MeasuredItem({
        epoch,
        itemId: "a1",
        rect: { top: 10, left: 10, width: 100, height: 40 }
      })
    )
    state = stepContainers(
      twoCols,
      state.drag,
      MultiContainerEvent.MeasuredItem({
        epoch,
        itemId: "b1",
        rect: { top: 10, left: 210, width: 100, height: 40 }
      })
    )
    state = stepContainers(
      twoCols,
      state.drag,
      MultiContainerEvent.MeasuredItem({
        epoch,
        itemId: "b2",
        rect: { top: 60, left: 210, width: 100, height: 40 }
      })
    )

    // Drag past the bottom half of b2 in right column -> overIndex === 2 (append)
    const moved = stepContainers(
      twoCols,
      state.drag,
      MultiContainerEvent.Moved({
        x: 250,
        y: 120
      })
    )
    assert.equal(moved.drag.overContainerId, "right")
    assert.equal(moved.drag.overIndex, 2)

    const settling = stepContainers(twoCols, moved.drag, MultiContainerEvent.Released())
    assert.equal(settling.drag.session.phase, "dropping")
    assert.equal(settling.drag.session.x, 200)
    assert.equal(settling.drag.session.y, 90)
  })
})

describe("hierarchical tree engine", () => {
  it("flattens, rebuilds, collapses, projects depth, and moves subtrees", () => {
    const flat = flattenTree(sampleTree)
    assert.equal(flat.length, 4)
    assert.equal(getChildCount(flat, "root-a"), 2)
    assert.deepEqual(decodeTreeItems(encodeTreeItems(flat)), flat)

    const rebuilt = buildTree(flat)
    assert.equal(rebuilt[0]?.children.length, 2)

    const collapsed = removeChildrenOf(flat, ["root-a"])
    assert.deepEqual(
      collapsed.map((i) => i.id),
      ["root-a", "root-b"]
    )

    const projection = getProjection(flat, "root-b", "child-a2", 24, 24)
    assert.equal(projection.depth, 1)
    assert.equal(projection.parentId, "root-a")

    const movedSubtree = moveTreeItem(flat, "root-a", "root-b", 0, null)
    assert.deepEqual(
      movedSubtree.map((i) => i.id),
      ["root-b", "root-a", "child-a1", "child-a2"]
    )

    // Cycle guard rejects moving an ancestor under its own descendant
    assert.equal(moveTreeItem(flat, "root-a", "child-a1", 1, "root-a"), flat)

    // Dropping a preceding item as a sibling after a collapsed parent keeps its children grouped
    const parentSecond = flattenTree([
      { id: "first", label: "First", children: [] },
      {
        id: "collapsed-parent",
        label: "Collapsed",
        collapsed: true,
        children: [{ id: "nested", label: "Nested", children: [] }]
      }
    ])
    const afterCollapsed = moveTreeItem(parentSecond, "first", "collapsed-parent", 0, null)
    assert.deepEqual(
      afterCollapsed.map((i) => i.id),
      ["collapsed-parent", "nested", "first"]
    )
  })

  it("hides the rows under nested, sibling and unknown collapsed ids", () => {
    const flat = flattenTree([
      {
        id: "a",
        label: "A",
        children: [{ id: "a1", label: "A1", children: [{ id: "a11", label: "A11", children: [] }] }]
      },
      { id: "b", label: "B", children: [{ id: "b1", label: "B1", children: [] }] }
    ])
    const ids = (collapsed: ReadonlyArray<string>) =>
      removeChildrenOf(flat, collapsed).map((i) => i.id)
    assert.deepEqual(ids(["a1"]), ["a", "a1", "b", "b1"])
    assert.deepEqual(ids(["a1", "a"]), ["a", "b", "b1"])
    assert.deepEqual(ids(["a", "b", "missing"]), ["a", "b"])
  })

  it("collapses a long chain of collapsed rows in linear time", () => {
    const chain = Array.from({ length: 20_000 }, (_, i) => ({
      id: `n${i}`,
      label: "",
      parentId: i === 0 ? null : `n${i - 1}`,
      depth: i,
      collapsed: true
    }))
    const started = performance.now()
    const visible = removeChildrenOf(
      chain,
      chain.map((item) => item.id)
    )
    assert.deepEqual(
      visible.map((i) => i.id),
      ["n0"]
    )
    assert.ok(performance.now() - started < 1000)
  })

  it("clamps minDepth to maxDepth and resolves parentId across depth gaps in getProjection", () => {
    const withChild = [
      { id: "root", label: "Root", parentId: null, depth: 0 },
      { id: "child", label: "Child", parentId: "root", depth: 1 }
    ]
    const rootProjection = getProjection(withChild, "root", "root", 0, 24)
    assert.equal(rootProjection.minDepth <= rootProjection.maxDepth, true)
    assert.equal(rootProjection.depth, 0)
    assert.equal(rootProjection.parentId, null)

    const gapped = [
      { id: "a", label: "A", parentId: null, depth: 0 },
      { id: "a-grand", label: "AG", parentId: "a", depth: 2 },
      { id: "b", label: "B", parentId: null, depth: 0 }
    ]
    const gapProjection = getProjection(gapped, "b", "a-grand", 24, 24)
    assert.equal(gapProjection.depth, 1)
    assert.equal(gapProjection.parentId, "a")
  })
})
