import { escapeRegExp } from 'lodash'
import { v4 as uuidv4 } from 'uuid'
import { createLogger } from '@/lib/logs/console/logger'
import {
  parseImportedWorkflowFile,
  type WorkflowTransferRecord,
} from '@/lib/workflows/import-export'
import {
  getLoopContextId,
  getSubflowInsidePaths,
  SYSTEM_REFERENCE_PREFIXES,
} from '@/lib/workflows/references'
import { rewriteWorkflowReferenceValue } from '@/lib/yjs/workflow-reference-rewrite'
import { generateLoopBlocks, generateParallelBlocks } from '@/stores/workflows/workflow/utils'

const logger = createLogger('WorkflowJsonImporter')
type ImportedWorkflowState = WorkflowTransferRecord['state']

/**
 * Generate new IDs for all blocks and edges to avoid conflicts
 */
function regenerateIds(workflowState: ImportedWorkflowState): ImportedWorkflowState {
  const blockIdMap = new Map<string, string>()
  const newBlocks: ImportedWorkflowState['blocks'] = {}

  // First pass: create new IDs for all blocks
  Object.entries(workflowState.blocks).forEach(([oldId, block]) => {
    const newId = uuidv4()
    blockIdMap.set(oldId, newId)
    newBlocks[newId] = {
      ...block,
      id: newId,
    }
  })

  // Second pass: update edges with new block IDs
  const newEdges = workflowState.edges.map((edge) => ({
    ...edge,
    id: uuidv4(), // Generate new edge ID
    source: blockIdMap.get(edge.source) || edge.source,
    target: blockIdMap.get(edge.target) || edge.target,
  }))

  // Third pass: update loops with new block IDs
  // CRITICAL: Loop IDs must match their block IDs (loops are keyed by their block ID)
  const newLoops: ImportedWorkflowState['loops'] = {}
  Object.entries(generateLoopBlocks(workflowState.blocks)).forEach(([oldLoopId, loop]) => {
    // Map the loop ID using the block ID mapping (loop ID = block ID)
    const newLoopId = blockIdMap.get(oldLoopId) || oldLoopId
    newLoops[newLoopId] = {
      ...loop,
      id: newLoopId,
      nodes: loop.nodes.map((nodeId) => blockIdMap.get(nodeId) || nodeId),
    }
  })

  // Fourth pass: update parallels with new block IDs
  // CRITICAL: Parallel IDs must match their block IDs (parallels are keyed by their block ID)
  const newParallels: ImportedWorkflowState['parallels'] = {}
  Object.entries(generateParallelBlocks(workflowState.blocks)).forEach(
    ([oldParallelId, parallel]) => {
      // Map the parallel ID using the block ID mapping (parallel ID = block ID)
      const newParallelId = blockIdMap.get(oldParallelId) || oldParallelId
      newParallels[newParallelId] = {
        ...parallel,
        id: newParallelId,
        nodes: parallel.nodes.map((nodeId) => blockIdMap.get(nodeId) || nodeId),
      }
    }
  )

  // Fifth pass: update any block references in subblock values
  Object.entries(newBlocks).forEach(([blockId, block]) => {
    if (block.subBlocks) {
      Object.entries(block.subBlocks).forEach(([subBlockId, subBlock]) => {
        let updatedValue = subBlock.value
        blockIdMap.forEach((newId, oldId) => {
          // The resolver ends the block token at the first dot.
          if (oldId.includes('.')) return
          const prefix = oldId.trim().toLowerCase()
          let systemPathExclusion = ''
          if (SYSTEM_REFERENCE_PREFIXES.has(prefix)) {
            if (prefix !== 'loop' && prefix !== 'parallel') return
            const parent = Object.values(prefix === 'loop' ? newLoops : newParallels).find(
              ({ nodes }) => nodes.includes(blockId)
            )
            const contextId =
              prefix === 'loop' ? getLoopContextId(blockId, newLoops, parent?.id) : parent?.id
            if (contextId) {
              // Execution reserves currentItem even outside collection modes.
              const paths = new Set([
                'currentItem',
                ...getSubflowInsidePaths(prefix, contextId, newLoops, newParallels),
              ])
              systemPathExclusion = `(?!\\.(?:${[...paths].join('|')})(?=[.>]))`
            }
          }
          updatedValue = rewriteWorkflowReferenceValue(
            updatedValue,
            new RegExp(`<${escapeRegExp(oldId)}${systemPathExclusion}(?=[.>])`, 'g'),
            `<${newId}`
          )
        })
        if (updatedValue !== subBlock.value) {
          block.subBlocks[subBlockId] = {
            ...subBlock,
            value: updatedValue,
          }
        }
      })
    }

    // Update parentId references in block.data
    if (block.data?.parentId) {
      const newParentId = blockIdMap.get(block.data.parentId)
      if (newParentId) {
        block.data.parentId = newParentId
      } else {
        // Parent ID not in mapping - this shouldn't happen but log it
        logger.warn(`Block ${blockId} references unmapped parent ${block.data.parentId}`)
        // Remove invalid parent reference
        block.data.parentId = undefined
        block.data.extent = undefined
      }
    }
  })

  return {
    ...workflowState,
    blocks: newBlocks,
    edges: newEdges,
    loops: newLoops,
    parallels: newParallels,
  }
}

export function parseWorkflowJson(
  jsonContent: string,
  regenerateIdsFlag = true
): {
  data: WorkflowTransferRecord | null
  errors: string[]
} {
  const parseFailures: string[] = []

  try {
    let data: unknown
    try {
      data = JSON.parse(jsonContent)
    } catch (parseError) {
      logger.error('Failed to parse workflow JSON:', parseError)
      parseFailures.push('Invalid JSON: file could not be parsed')
      return { data: null, errors: parseFailures }
    }

    if (!data || typeof data !== 'object') {
      parseFailures.push('Invalid JSON: root must be an object')
      return { data: null, errors: parseFailures }
    }

    logger.info('Parsing workflow JSON', {
      version: (data as Record<string, unknown>).version,
      fileType: (data as Record<string, unknown>).fileType,
      exportedFrom: (data as Record<string, unknown>).exportedFrom,
    })

    const { data: importedWorkflow, errors: importFailures } = parseImportedWorkflowFile(data)

    if (!importedWorkflow || importFailures.length > 0) {
      return { data: null, errors: importFailures }
    }

    let workflowData: WorkflowTransferRecord = importedWorkflow

    if (regenerateIdsFlag) {
      workflowData = {
        ...workflowData,
        state: regenerateIds(workflowData.state),
      }
      logger.info('Regenerated IDs for imported workflow to avoid conflicts')
    }

    logger.info('Successfully parsed workflow JSON', {
      name: workflowData.name,
      description: workflowData.description,
      blocksCount: Object.keys(workflowData.state.blocks).length,
      edgesCount: workflowData.state.edges.length,
      loopsCount: Object.keys(workflowData.state.loops).length,
      parallelsCount: Object.keys(workflowData.state.parallels).length,
    })

    return { data: workflowData, errors: [] }
  } catch (error) {
    logger.error('Failed to parse workflow JSON:', error)
    parseFailures.push('Unexpected error while parsing workflow file')
    return { data: null, errors: parseFailures }
  }
}
