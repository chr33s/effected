import { Number as Num } from "effect"
import { reorder } from "./drag.ts"
import type { DataMap, TreeItem } from "./schema.ts"

export interface TreeNode {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly collapsed?: boolean
  readonly disabled?: boolean
  readonly data?: DataMap
  readonly children: ReadonlyArray<TreeNode>
}

export interface TreeProjection {
  readonly depth: number
  readonly maxDepth: number
  readonly minDepth: number
  readonly parentId: string | null
}

interface MutableTreeItem {
  id: string
  label: string
  parentId: string | null
  depth: number
  description?: string
  collapsed?: boolean
  disabled?: boolean
  data?: DataMap
}

interface MutableTreeNode {
  id: string
  label: string
  description?: string
  collapsed?: boolean
  disabled?: boolean
  data?: DataMap
  children: Array<TreeNode>
}

export function flattenTree(
  nodes: ReadonlyArray<TreeNode>,
  parentId: string | null = null,
  depth = 0
): ReadonlyArray<TreeItem> {
  const result: Array<TreeItem> = []
  for (const node of nodes) {
    const item: MutableTreeItem = {
      id: node.id,
      label: node.label,
      parentId,
      depth
    }
    if (node.description !== undefined) {
      item.description = node.description
    }
    if (node.collapsed !== undefined) {
      item.collapsed = node.collapsed
    }
    if (node.disabled !== undefined) {
      item.disabled = node.disabled
    }
    if (node.data !== undefined) {
      item.data = node.data
    }
    result.push(item)
    if (node.children.length > 0) {
      result.push(...flattenTree(node.children, node.id, depth + 1))
    }
  }
  return result
}

export function buildTree(items: ReadonlyArray<TreeItem>): ReadonlyArray<TreeNode> {
  const childrenMap = new Map<string, Array<TreeNode>>()
  const roots: Array<TreeNode> = []
  const nodeMap = new Map<string, TreeNode>()

  for (const item of items) {
    const children: Array<TreeNode> = []
    childrenMap.set(item.id, children)
    const treeNode: MutableTreeNode = {
      id: item.id,
      label: item.label,
      children
    }
    if (item.description !== undefined) {
      treeNode.description = item.description
    }
    if (item.collapsed !== undefined) {
      treeNode.collapsed = item.collapsed
    }
    if (item.disabled !== undefined) {
      treeNode.disabled = item.disabled
    }
    if (item.data !== undefined) {
      treeNode.data = item.data
    }
    nodeMap.set(item.id, treeNode)
  }

  for (const item of items) {
    const node = nodeMap.get(item.id)
    if (node === undefined) {
      continue
    }
    if (item.parentId === null) {
      roots.push(node)
    } else {
      const siblings = childrenMap.get(item.parentId)
      if (siblings !== undefined) {
        siblings.push(node)
      } else {
        roots.push(node)
      }
    }
  }

  return roots
}

export function getDescendantIds(
  items: ReadonlyArray<TreeItem>,
  parentId: string
): ReadonlyArray<string> {
  const ids: Array<string> = []
  const parentSet = new Set<string>([parentId])
  for (const item of items) {
    if (item.parentId !== null && parentSet.has(item.parentId)) {
      ids.push(item.id)
      parentSet.add(item.id)
    }
  }
  return ids
}

export function getChildCount(items: ReadonlyArray<TreeItem>, id: string): number {
  return getDescendantIds(items, id).length
}

/** Removes descendants of any item in `collapsedIds` from the visible flattened list. */
export function removeChildrenOf(
  items: ReadonlyArray<TreeItem>,
  collapsedIds: ReadonlyArray<string>
): ReadonlyArray<TreeItem> {
  if (collapsedIds.length === 0) {
    return items
  }
  // One pass for all the ids: a row is hidden when its parent is collapsed or hidden.
  const hidden = new Set<string>()
  const closed = new Set<string>(collapsedIds)
  for (const item of items) {
    if (item.parentId !== null && closed.has(item.parentId)) {
      hidden.add(item.id)
      closed.add(item.id)
    }
  }
  return items.filter((item) => !hidden.has(item.id))
}

/**
 * Computes the projected tree depth and parent for `activeId` dropped over `overId`
 * given horizontal drag offset `dragOffsetX` and per-level `indentationWidth`.
 */
export function getProjection(
  items: ReadonlyArray<TreeItem>,
  activeId: string,
  overId: string,
  dragOffsetX: number,
  indentationWidth: number
): TreeProjection {
  const activeIndex = items.findIndex((i) => i.id === activeId)
  const overIndex = items.findIndex((i) => i.id === overId)
  const activeItem = items[activeIndex]
  if (activeItem === undefined || overIndex === -1) {
    return { depth: 0, maxDepth: 0, minDepth: 0, parentId: null }
  }

  const reordered = reorder(items, activeIndex, overIndex)
  const newIndex = reordered.findIndex((i) => i.id === activeId)
  const previousItem = reordered[newIndex - 1]
  const nextItem = reordered[newIndex + 1]

  const maxDepth = previousItem !== undefined ? previousItem.depth + 1 : 0
  const minDepth = Math.min(maxDepth, nextItem !== undefined ? nextItem.depth : 0)
  const dragDepth = indentationWidth > 0 ? Math.round(dragOffsetX / indentationWidth) : 0
  const projectedDepth = activeItem.depth + dragDepth
  const depth = Num.clamp(projectedDepth, { minimum: minDepth, maximum: maxDepth })

  let parentId: string | null = null
  if (depth > 0 && previousItem !== undefined) {
    if (depth === previousItem.depth) {
      parentId = previousItem.parentId
    } else if (depth > previousItem.depth) {
      parentId = previousItem.id
    } else {
      for (let i = newIndex - 1; i >= 0; i--) {
        const candidate = reordered[i]
        if (candidate === undefined) {
          continue
        }
        if (candidate.depth === depth) {
          parentId = candidate.parentId
          break
        }
        if (candidate.depth === depth - 1) {
          parentId = candidate.id
          break
        }
      }
    }
  }

  return { depth, maxDepth, minDepth, parentId }
}

/** Moves `activeId` (along with its subtree depth adjustments) to `overId` with `projectedDepth` and `projectedParentId`. */
export function moveTreeItem(
  items: ReadonlyArray<TreeItem>,
  activeId: string,
  overId: string,
  projectedDepth: number,
  projectedParentId: string | null
): ReadonlyArray<TreeItem> {
  const activeIndex = items.findIndex((i) => i.id === activeId)
  const overIndex = items.findIndex((i) => i.id === overId)
  const activeItem = items[activeIndex]
  if (activeItem === undefined || overIndex === -1) {
    return items
  }

  const descendantSet = new Set(getDescendantIds(items, activeId))
  if (
    descendantSet.has(overId) ||
    (projectedParentId !== null &&
      (projectedParentId === activeId || descendantSet.has(projectedParentId)))
  ) {
    return items
  }

  const depthDelta = projectedDepth - activeItem.depth

  const updated = items.map((item) => {
    if (item.id === activeId) {
      return { ...item, depth: projectedDepth, parentId: projectedParentId }
    }
    if (descendantSet.has(item.id)) {
      return { ...item, depth: Math.max(0, item.depth + depthDelta) }
    }
    return item
  })

  const blockIds = new Set<string>([activeId, ...descendantSet])
  const block: Array<TreeItem> = []
  const remaining: Array<TreeItem> = []

  for (const item of updated) {
    if (blockIds.has(item.id)) {
      block.push(item)
    } else {
      remaining.push(item)
    }
  }

  let effectiveOverIndex = overIndex
  const movingForward = overIndex > activeIndex
  if (movingForward) {
    const overDescendants = new Set(getDescendantIds(items, overId))
    if (
      overDescendants.size > 0 &&
      projectedParentId !== overId &&
      (projectedParentId === null || !overDescendants.has(projectedParentId))
    ) {
      for (let i = overIndex + 1; i < updated.length; i++) {
        const candidate = updated[i]
        if (candidate !== undefined && overDescendants.has(candidate.id)) {
          effectiveOverIndex = i
        }
      }
    }
  }

  let insertAt = 0
  for (let i = 0; i < updated.length; i++) {
    const item = updated[i]
    if (item === undefined || blockIds.has(item.id)) {
      continue
    }
    if (movingForward ? i <= effectiveOverIndex : i < effectiveOverIndex) {
      insertAt += 1
    }
  }

  const next = remaining.slice()
  next.splice(insertAt, 0, ...block)
  return next
}
