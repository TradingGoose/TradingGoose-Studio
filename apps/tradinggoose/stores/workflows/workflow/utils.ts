import type { Edge } from '@xyflow/react'
import { isSingleInstanceTrigger, normalizeBlockName } from '@/stores/workflows/utils'
import type { BlockState, Loop, Parallel } from '@/stores/workflows/workflow/types'

export function getWorkflowGraphIssue(
  blocks: Record<string, Pick<BlockState, 'type' | 'name' | 'data'>>,
  edges: Edge[] = []
): string | null {
  const names = new Set<string>()
  const types = new Set<string>()
  const checked = new Set<string>()
  for (const [id, block] of Object.entries(blocks)) {
    if (typeof block.name !== 'string' || !block.name.trim()) return `Missing block name ${id}`
    const name = normalizeBlockName(block.name)
    if (names.has(name)) return `Duplicate block name ${block.name}`
    names.add(name)
    if (types.has(block.type) && isSingleInstanceTrigger(block.type)) {
      return `Duplicate single-instance trigger ${block.type}`
    }
    types.add(block.type)
    const path = new Set<string>()
    let parent: string | undefined = id
    while (parent && !checked.has(parent)) {
      if (!Object.hasOwn(blocks, parent)) return `Missing parent block ${parent}`
      if (path.has(parent)) return `Circular block parenting at ${parent}`
      path.add(parent)
      parent = blocks[parent].data?.parentId
    }
    for (const ancestor of path) checked.add(ancestor)
  }
  return getWorkflowEdgeIssues(blocks, edges)[0] ?? null
}

export function getWorkflowEdgeIssues(blocks: Record<string, unknown>, edges: Edge[]): string[] {
  const issues: string[] = []
  if (!Array.isArray(edges) || edges.length === 0) return issues
  const blockIds = new Set(Object.keys(blocks))
  for (const edge of edges) {
    if (!edge || typeof edge !== 'object') {
      issues.push('Invalid edge structure')
      continue
    }
    if (!blockIds.has(edge.source))
      issues.push(`Edge references non-existent source block '${edge.source}'`)
    if (!blockIds.has(edge.target))
      issues.push(`Edge references non-existent target block '${edge.target}'`)
  }
  return issues
}

export function convertLoopBlockToLoop(
  loopBlockId: string,
  blocks: Record<string, BlockState>
): Loop | undefined {
  const loopBlock = blocks[loopBlockId]
  if (!loopBlock || loopBlock.type !== 'loop') return undefined

  const loopType = loopBlock.subBlocks.loopType.value as Loop['loopType']

  const loop: Loop = {
    id: loopBlockId,
    nodes: findChildNodes(loopBlockId, blocks),
    iterations: Number(loopBlock.subBlocks.iterations.value),
    loopType,
  }

  if (loopType === 'while' || loopType === 'doWhile') {
    loop.whileCondition = loopBlock.subBlocks.whileCondition.value as string
  } else {
    loop.forEachItems = loopBlock.subBlocks.forEachItems.value as Loop['forEachItems']
  }

  return loop
}

export function convertParallelBlockToParallel(
  parallelBlockId: string,
  blocks: Record<string, BlockState>
): Parallel | undefined {
  const parallelBlock = blocks[parallelBlockId]
  if (!parallelBlock || parallelBlock.type !== 'parallel') return undefined

  const parallelType = parallelBlock.subBlocks.parallelType.value as Parallel['parallelType']

  return {
    id: parallelBlockId,
    nodes: findChildNodes(parallelBlockId, blocks),
    distribution:
      parallelType === 'collection'
        ? (parallelBlock.subBlocks.distribution.value as Parallel['distribution'])
        : '',
    count: Number(parallelBlock.subBlocks.count.value),
    parallelType,
  }
}

/**
 * Find all nodes that are children of this container (loop or parallel)
 *
 * @param containerId - ID of the container to find children for
 * @param blocks - Record of all blocks in the workflow
 * @returns Array of node IDs that are direct children of this container
 */
export function findChildNodes(containerId: string, blocks: Record<string, BlockState>): string[] {
  return Object.values(blocks)
    .filter((block) => block.data?.parentId === containerId)
    .map((block) => block.id)
}

/**
 * Find all descendant nodes, including children, grandchildren, etc.
 *
 * @param containerId - ID of the container to find descendants for
 * @param blocks - Record of all blocks in the workflow
 * @returns Array of node IDs that are descendants of this container
 */
export function findAllDescendantNodes(
  containerId: string,
  blocks: Record<string, BlockState>
): string[] {
  const descendants: string[] = []
  const visited = new Set([containerId])
  const findDescendants = (parentId: string) => {
    findChildNodes(parentId, blocks).forEach((childId) => {
      if (visited.has(childId)) return
      visited.add(childId)
      descendants.push(childId)
      findDescendants(childId)
    })
  }

  findDescendants(containerId)
  return descendants
}

/** A lock protects the block and all of its descendants. */
export function isBlockProtected(
  blockId: string,
  blocks: Record<string, BlockState> | ((id: string) => BlockState | undefined)
): boolean {
  const getBlock = typeof blocks === 'function' ? blocks : (id: string) => blocks[id]
  const visited = new Set<string>()
  let id: string | undefined = blockId
  while (id && !visited.has(id)) {
    const block = getBlock(id)
    if (block?.locked) return true
    visited.add(id)
    id = block?.data?.parentId
  }
  return false
}

/**
 * Builds a complete collection of loops from the UI blocks
 *
 * @param blocks - Record of all blocks in the workflow
 * @returns Record of Loop objects for execution engine
 */
export function generateLoopBlocks(blocks: Record<string, BlockState>): Record<string, Loop> {
  const loops: Record<string, Loop> = {}

  // Find all loop nodes
  Object.entries(blocks)
    .filter(([_, block]) => block.type === 'loop')
    .forEach(([id, block]) => {
      const loop = convertLoopBlockToLoop(id, blocks)
      if (loop) {
        loops[id] = loop
      }
    })

  return loops
}

/**
 * Builds a complete collection of parallel blocks from the UI blocks
 *
 * @param blocks - Record of all blocks in the workflow
 * @returns Record of Parallel objects for execution engine
 */
export function generateParallelBlocks(
  blocks: Record<string, BlockState>
): Record<string, Parallel> {
  const parallels: Record<string, Parallel> = {}

  // Find all parallel nodes
  Object.entries(blocks)
    .filter(([_, block]) => block.type === 'parallel')
    .forEach(([id, block]) => {
      const parallel = convertParallelBlockToParallel(id, blocks)
      if (parallel) {
        parallels[id] = parallel
      }
    })

  return parallels
}

export function buildExecutableWorkflowData(blocks: Record<string, BlockState>, edges: Edge[]) {
  const executableBlocks = Object.fromEntries(
    Object.entries(blocks).filter(([, block]) => block?.type && block.enabled !== false)
  )
  const executableBlockIds = new Set(Object.keys(executableBlocks))
  const executableEdges = edges.filter(
    (edge) => executableBlockIds.has(edge.source) && executableBlockIds.has(edge.target)
  )

  return {
    blocks: executableBlocks,
    edges: executableEdges,
    loops: generateLoopBlocks(executableBlocks),
    parallels: generateParallelBlocks(executableBlocks),
  }
}
