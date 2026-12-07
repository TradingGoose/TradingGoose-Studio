'use client'

/**
 * Yjs-native React hooks for workflow state.
 *
 * These replace the Zustand workflow/subblock/variable stores by reading
 * directly from the Yjs document. Components subscribe via useSyncExternalStore
 * and mutations go through doc.transact().
 *
 * This is the SOLE source of truth for workflow editing state.
 */

import { createContext, useCallback, useContext, useEffect, useMemo } from 'react'
import type { Edge } from '@xyflow/react'
import { omit } from 'lodash'
import type * as Y from 'yjs'
import { shallow } from 'zustand/shallow'
import { escapeRegExp } from '@/lib/utils'
import { readBlockOutputs } from '@/lib/workflows/block-outputs'
import { buildInitialSubBlockStates, stringifySubBlockValue } from '@/lib/workflows/subblock-values'
import { TriggerUtils } from '@/lib/workflows/triggers'
import { YJS_ORIGINS, type YjsOrigin } from '@/lib/yjs/transaction-origins'
import { useYjsSubscription } from '@/lib/yjs/use-yjs-subscription'
import { rewriteWorkflowContentReferences } from '@/lib/yjs/workflow-reference-rewrite'
import { WORKFLOW_BLOCK_DELETED, WORKFLOW_BLOCK_STATE } from '@/lib/yjs/workflow-serializers'
import {
  getVariablesMap,
  getVariablesSnapshot,
  materializeWorkflowBlockFields,
  materializeWorkflowFields,
  readWorkflowBlocks,
  readWorkflowMap,
  readWorkflowSubBlockFieldsMap,
  readWorkflowSubBlockFieldValue,
  readWorkflowTextField,
  setWorkflowBlock,
  setWorkflowSubBlockValues,
  YJS_KEYS,
} from '@/lib/yjs/workflow-session'
import { useOptionalWorkflowSession, useWorkflowSession } from '@/lib/yjs/workflow-session-host'
import {
  addWorkflowVariable,
  deleteWorkflowVariable,
  duplicateWorkflowVariable,
  updateWorkflowVariable,
} from '@/lib/yjs/workflow-variables'
import { getBlock } from '@/blocks'
import { resolveOutputType } from '@/blocks/utils'
import type { Variable } from '@/stores/variables/types'
import { normalizeBlockName } from '@/stores/workflows/utils'
import type {
  BlockState,
  Loop,
  Parallel,
  Position,
  SubBlockState,
} from '@/stores/workflows/workflow/types'
import {
  findAllDescendantNodes,
  generateLoopBlocks,
  generateParallelBlocks,
  isBlockProtected,
} from '@/stores/workflows/workflow/utils'

// ---------------------------------------------------------------------------
// Generic Yjs map subscriber
// ---------------------------------------------------------------------------

function useYjsMapValue<T>(doc: Y.Doc | null, mapName: string, key: string, fallback: T): T {
  // Perf: use shallow observe instead of observeDeep so that changes to
  // other keys on the same Y.Map (e.g. edges changes) don't wake up
  // subscribers that only care about a single key (e.g. lastSaved).
  const subscribe = useMemo(() => {
    if (!doc) return (cb: () => void) => () => {}
    const ymap = doc.getMap(mapName)
    return (cb: () => void) => {
      const handler = (event: Y.YMapEvent<any>) => {
        // Only bump version when our specific key was modified
        if (!event.keysChanged.has(key)) return
        cb()
      }
      ymap.observe(handler)
      return () => ymap.unobserve(handler)
    }
  }, [doc, mapName, key])

  const extract = useCallback(() => {
    if (!doc) return fallback
    return (doc.getMap(mapName).get(key) ?? fallback) as T
  }, [doc, mapName, key, fallback])

  return useYjsSubscription(subscribe, extract, fallback)
}

// ---------------------------------------------------------------------------
// Workflow graph state hooks (read-only subscriptions)
// ---------------------------------------------------------------------------

const EMPTY_BLOCKS: Record<string, BlockState> = {}
const EMPTY_EDGES: Edge[] = []

/** Subscribe to the full blocks record from the Yjs workflow doc */
export function useWorkflowBlocks(): Record<string, BlockState> {
  const session = useOptionalWorkflowSession()
  const doc = session?.doc ?? null

  const subscribe = useMemo(() => {
    if (!doc) return (cb: () => void) => () => {}

    const subBlockFields = readWorkflowSubBlockFieldsMap(doc)
    return (cb: () => void) => {
      subBlockFields.observeDeep(cb)
      return () => subBlockFields.unobserveDeep(cb)
    }
  }, [doc])

  const extract = useCallback(() => {
    if (!doc) return EMPTY_BLOCKS

    return materializeWorkflowFields(readWorkflowSubBlockFieldsMap(doc))
  }, [doc])

  return useYjsSubscription(subscribe, extract, EMPTY_BLOCKS, shallow)
}

/** Subscribe to the edges array from the Yjs workflow doc */
export function useWorkflowEdges(): Edge[] {
  const session = useOptionalWorkflowSession()
  return useYjsMapValue(session?.doc ?? null, YJS_KEYS.WORKFLOW, YJS_KEYS.EDGES, EMPTY_EDGES)
}

/** Subscribe to the loops record from the Yjs workflow doc */
export function useWorkflowLoops(): Record<string, Loop> {
  const blocks = useWorkflowBlocks()
  return useMemo(() => generateLoopBlocks(blocks), [blocks])
}

/** Subscribe to the parallels record from the Yjs workflow doc */
export function useWorkflowParallels(): Record<string, Parallel> {
  const blocks = useWorkflowBlocks()
  return useMemo(() => generateParallelBlocks(blocks), [blocks])
}

/** Subscribe to a single block by id (fine-grained: only re-renders when this block changes) */
export function useBlock(blockId: string): BlockState | null {
  const session = useOptionalWorkflowSession()
  const doc = blockId ? (session?.doc ?? null) : null

  const subscribe = useMemo(() => {
    if (!doc) return (cb: () => void) => () => {}
    const subBlockFields = readWorkflowSubBlockFieldsMap(doc)

    return (cb: () => void) => {
      const subBlockFieldsHandler = (events: Y.YEvent<any>[]) => {
        for (const event of events) {
          if (
            event.path[0] === blockId ||
            (event.path.length === 0 && (event as Y.YMapEvent<any>).keysChanged.has(blockId))
          ) {
            cb()
            return
          }
        }
      }

      subBlockFields.observeDeep(subBlockFieldsHandler)
      return () => subBlockFields.unobserveDeep(subBlockFieldsHandler)
    }
  }, [blockId, doc])

  const extract = useCallback(() => {
    if (!doc) return null
    return materializeWorkflowBlockFields(readWorkflowSubBlockFieldsMap(doc).get(blockId))
  }, [blockId, doc])

  return useYjsSubscription(subscribe, extract, null, shallow)
}

/** Subscribe to whether a block is locked or nested inside a locked container */
export function useBlockProtection(blockId: string): boolean {
  const session = useOptionalWorkflowSession()
  const doc = session?.doc ?? null

  const subscribe = useMemo(() => {
    if (!doc) return (cb: () => void) => () => {}
    const fields = readWorkflowSubBlockFieldsMap(doc)
    return (cb: () => void) => {
      const handler = (events: Y.YEvent<any>[]) => {
        for (const event of events) {
          if (event.path.length === 0) return cb()
          if (event.path.length !== 1) continue
          if (event.changes.keys.has(WORKFLOW_BLOCK_DELETED)) return cb()
          const change = event.changes.keys.get(WORKFLOW_BLOCK_STATE)
          if (!change) continue
          const block = event.target.get(WORKFLOW_BLOCK_STATE)
          if (
            change.oldValue?.locked !== block?.locked ||
            change.oldValue?.data?.parentId !== block?.data?.parentId
          )
            return cb()
        }
      }
      fields.observeDeep(handler)
      return () => fields.unobserveDeep(handler)
    }
  }, [doc])

  const extract = useCallback(() => {
    if (!doc || !blockId) return false
    const blocks = readWorkflowSubBlockFieldsMap(doc)
    return isBlockProtected(blockId, (id) => {
      const fields = blocks.get(id)
      return fields?.get(WORKFLOW_BLOCK_DELETED) ? undefined : fields?.get(WORKFLOW_BLOCK_STATE)
    })
  }, [blockId, doc])

  return useYjsSubscription(subscribe, extract, false)
}

const EMPTY_FIELD = { value: null as any, yText: null as Y.Text | null }

// Nested editors bind their field to its owning tool's params.
export const WorkflowFieldBinding = createContext<{
  blockId: string
  subBlockId: string
  value: any
  setValue: (value: any) => void
} | null>(null)

function useFieldBinding(blockId: string, subBlockId: string) {
  const binding = useContext(WorkflowFieldBinding)
  return binding?.blockId === blockId && binding.subBlockId === subBlockId ? binding : null
}

function useWorkflowFieldState(blockId: string, subBlockId: string, enabled = true) {
  const session = useOptionalWorkflowSession()
  const doc = enabled ? (session?.doc ?? null) : null

  const subscribe = useMemo(() => {
    if (!doc) return (cb: () => void) => () => {}
    const fields = readWorkflowSubBlockFieldsMap(doc)
    return (cb: () => void) => {
      const fieldHandler = (events: Y.YEvent<any>[]) => {
        for (const event of events) {
          if (
            (event.path.length === 0 && (event as Y.YMapEvent<any>).keysChanged.has(blockId)) ||
            (event.path[0] === blockId &&
              (event.path[1] === subBlockId ||
                (event.path.length === 1 &&
                  ((event as Y.YMapEvent<any>).keysChanged.has(subBlockId) ||
                    (event as Y.YMapEvent<any>).keysChanged.has(WORKFLOW_BLOCK_DELETED)))))
          ) {
            cb()
            return
          }
        }
      }
      fields.observeDeep(fieldHandler)
      return () => {
        fields.unobserveDeep(fieldHandler)
      }
    }
  }, [doc, blockId, subBlockId])

  const extract = useCallback(() => {
    if (!doc) return EMPTY_FIELD
    return {
      value: readWorkflowSubBlockFieldValue(doc, blockId, subBlockId),
      yText: readWorkflowTextField(doc, blockId, subBlockId),
    }
  }, [doc, blockId, subBlockId])

  return useYjsSubscription(subscribe, extract, EMPTY_FIELD, shallow)
}

/** Subscribe to a specific subblock value. */
export function useSubBlockValue(blockId: string, subBlockId: string): any {
  const binding = useFieldBinding(blockId, subBlockId)
  const field = useWorkflowFieldState(blockId, subBlockId, !binding)
  return binding ? binding.value : field.value
}

export function useWorkflowField(
  blockId: string,
  subBlockId: string,
  fallback = '',
  options: { enabled?: boolean; collaborative?: boolean } = {}
): {
  value: string
  yText: Y.Text | null
  setValue: (value: string) => void
} {
  const session = useOptionalWorkflowSession()
  const transactWorkflow = session?.transactWorkflow
  const enabled = options.enabled ?? true
  const collaborative = options.collaborative ?? true
  const binding = useFieldBinding(blockId, subBlockId)
  const useDocument = enabled && !binding
  const doc = useDocument ? (session?.doc ?? null) : null
  const field = useWorkflowFieldState(blockId, subBlockId, useDocument)
  const value = field.value === undefined || !doc ? fallback : stringifySubBlockValue(field.value)

  const setValue = useCallback(
    (nextValue: string) =>
      transactWorkflow?.((workflowDoc) => {
        setWorkflowSubBlockValues(workflowDoc, [
          { blockId, subBlockId, value: nextValue, collaborative },
        ])
      }, YJS_ORIGINS.USER),
    [blockId, collaborative, subBlockId, transactWorkflow]
  )

  useEffect(() => {
    if (!doc || !collaborative || !transactWorkflow || field.yText) return
    transactWorkflow((workflowDoc) => {
      const currentValue = readWorkflowSubBlockFieldValue(workflowDoc, blockId, subBlockId)
      setWorkflowSubBlockValues(workflowDoc, [
        {
          blockId,
          subBlockId,
          value: currentValue === undefined ? fallback : currentValue,
          collaborative,
        },
      ])
    }, YJS_ORIGINS.SYSTEM)
  }, [blockId, collaborative, doc, fallback, field, subBlockId, transactWorkflow])

  return enabled && binding
    ? { value: stringifySubBlockValue(binding.value), yText: null, setValue: binding.setValue }
    : { value, yText: field.yText, setValue }
}

/** Subscribe to all variables from the Yjs doc */
const EMPTY_VARIABLES: Record<string, any> = {}

export function useWorkflowVariables(): Record<string, any> {
  const session = useOptionalWorkflowSession()
  const doc = session?.doc ?? null

  const subscribe = useMemo(() => {
    if (!doc) return (cb: () => void) => () => {}
    const variables = getVariablesMap(doc)
    return (cb: () => void) => {
      variables.observe(cb)
      return () => variables.unobserve(cb)
    }
  }, [doc])

  const extract = useCallback(() => (doc ? getVariablesSnapshot(doc) : EMPTY_VARIABLES), [doc])

  return useYjsSubscription(subscribe, extract, EMPTY_VARIABLES, shallow)
}

// ---------------------------------------------------------------------------
// Workflow mutation helpers
// ---------------------------------------------------------------------------

/**
 * Returns mutation methods that write directly to the Yjs doc.
 * These replace the Zustand store actions.
 */
export function useWorkflowMutations() {
  const session = useWorkflowSession()
  const { doc, transactWorkflow } = session
  const binding = useContext(WorkflowFieldBinding)

  const patchBlock = useCallback(
    (
      id: string,
      updater: (block: any) => any,
      options?: {
        origin?: YjsOrigin
      }
    ) => {
      transactWorkflow((d) => {
        const fields = readWorkflowSubBlockFieldsMap(d).get(id)
        const block = fields?.get(WORKFLOW_BLOCK_STATE)
        if (!fields || !block || fields.get(WORKFLOW_BLOCK_DELETED)) return
        const updated = updater(block)
        if (updated !== block) fields.set(WORKFLOW_BLOCK_STATE, updated)
      }, options?.origin ?? YJS_ORIGINS.USER)
    },
    [transactWorkflow]
  )

  const addEdge = useCallback(
    (edge: Edge) => {
      transactWorkflow((d) => {
        const wMap = readWorkflowMap(d)
        const edges: Edge[] = wMap.get(YJS_KEYS.EDGES) ?? []

        // Don't add duplicate edges
        const exists = edges.some(
          (e) =>
            e.source === edge.source &&
            e.target === edge.target &&
            e.sourceHandle === edge.sourceHandle &&
            e.targetHandle === edge.targetHandle
        )
        if (exists) return

        wMap.set(YJS_KEYS.EDGES, [...edges, edge])
      }, YJS_ORIGINS.USER)
    },
    [transactWorkflow]
  )

  const addBlock = useCallback(
    (
      id: string,
      type: string,
      name: string,
      position: Position,
      data?: Record<string, any>,
      parentId?: string,
      extent?: 'parent',
      blockProperties?: {
        enabled?: boolean
        locked?: boolean
        horizontalHandles?: boolean
        isWide?: boolean
        advancedMode?: boolean
        triggerMode?: boolean
        height?: number
        /** Pre-populate subblock values before activation. */
        initialSubBlockValues?: Record<string, any>
        autoConnectEdge?: Edge
      }
    ) => {
      const blockConfig = getBlock(type)
      let subBlocks: Record<string, SubBlockState> = {}
      const outputs: Record<string, any> = {}

      if (blockConfig) {
        const initValues = blockProperties?.initialSubBlockValues
        subBlocks = buildInitialSubBlockStates(blockConfig.subBlocks, initValues) as Record<
          string,
          SubBlockState
        >

        Object.assign(
          outputs,
          resolveOutputType(readBlockOutputs(type, subBlocks, blockProperties?.triggerMode))
        )
      }

      const block: BlockState = {
        id,
        type,
        name,
        position,
        subBlocks,
        outputs,
        enabled: blockProperties?.enabled ?? true,
        locked: blockProperties?.locked ?? false,
        horizontalHandles: blockProperties?.horizontalHandles ?? true,
        isWide: blockProperties?.isWide ?? false,
        advancedMode: blockProperties?.advancedMode ?? false,
        triggerMode: blockProperties?.triggerMode ?? false,
        height: blockProperties?.height ?? 0,
        data: {
          ...data,
          ...(parentId ? { parentId, extent: extent ?? 'parent' } : {}),
        },
      }

      const writeBlock = (d: Y.Doc) => {
        setWorkflowBlock(d, id, block)
        setWorkflowSubBlockValues(
          d,
          Object.entries(subBlocks).map(([subBlockId, field]) => ({
            blockId: id,
            subBlockId,
            value: field.value,
          }))
        )
      }
      let canAdd = false
      // Initial fields stay outside undo; activation alone owns the block's lifetime.
      transactWorkflow((d) => {
        if (TriggerUtils.wouldViolateSingleInstance(omit(readWorkflowBlocks(d), id), type)) return
        const fields = readWorkflowSubBlockFieldsMap(d).get(id)
        if (fields && !fields.get(WORKFLOW_BLOCK_DELETED)) return
        canAdd = true
        writeBlock(d)
        readWorkflowSubBlockFieldsMap(d).get(id)!.set(WORKFLOW_BLOCK_DELETED, true)
      }, YJS_ORIGINS.SYSTEM)
      if (!canAdd) return
      transactWorkflow((d) => {
        const fields = readWorkflowSubBlockFieldsMap(d).get(id)
        if (fields?.get(WORKFLOW_BLOCK_DELETED)) fields.delete(WORKFLOW_BLOCK_DELETED)
        else writeBlock(d)
        if (blockProperties?.autoConnectEdge) addEdge(blockProperties.autoConnectEdge)
      }, YJS_ORIGINS.USER)
    },
    [transactWorkflow, addEdge]
  )

  const removeBlock = useCallback(
    (id: string) => {
      transactWorkflow((d) => {
        const wMap = readWorkflowMap(d)
        const subBlockFields = readWorkflowSubBlockFieldsMap(d)
        const edges: Edge[] = wMap.get(YJS_KEYS.EDGES) ?? []
        const descendants = findAllDescendantNodes(id, readWorkflowBlocks(d))
        const allIdsToRemove = new Set([id, ...descendants])

        for (const blockId of allIdsToRemove) {
          const fields = subBlockFields.get(blockId)
          if (fields && !fields.get(WORKFLOW_BLOCK_DELETED))
            fields.set(WORKFLOW_BLOCK_DELETED, true)
        }

        // Remove connected edges
        const filteredEdges = edges.filter(
          (e) => !allIdsToRemove.has(e.source) && !allIdsToRemove.has(e.target)
        )

        if (filteredEdges.length !== edges.length) wMap.set(YJS_KEYS.EDGES, filteredEdges)
      }, YJS_ORIGINS.USER)
    },
    [transactWorkflow]
  )

  const removeEdge = useCallback(
    (edgeId: string) => {
      transactWorkflow((d) => {
        const wMap = readWorkflowMap(d)
        const edges: Edge[] = (wMap.get(YJS_KEYS.EDGES) ?? []).filter((e: Edge) => e.id !== edgeId)
        wMap.set(YJS_KEYS.EDGES, edges)
      }, YJS_ORIGINS.USER)
    },
    [transactWorkflow]
  )

  const updateBlockPosition = useCallback(
    (
      id: string,
      position: Position,
      options?: {
        origin?: YjsOrigin
      }
    ) => patchBlock(id, (block) => ({ ...block, position }), options),
    [patchBlock]
  )

  const updateBlockName = useCallback(
    (id: string, name: string): boolean => {
      if (!doc) return false
      const trimmedName = name.trim()
      if (!trimmedName) return false
      let success = false

      // Perform the uniqueness check AND write inside a single transaction
      // to avoid a TOCTOU race in collaborative sessions where another user
      // could mutate blocks between the read and the write.
      transactWorkflow((d) => {
        const blocks = readWorkflowSubBlockFieldsMap(d)
        const fields = blocks.get(id)
        const block = fields?.get(WORKFLOW_BLOCK_STATE)
        if (!fields || !block || fields.get(WORKFLOW_BLOCK_DELETED)) return

        const normalizedRequestedName = normalizeBlockName(trimmedName)
        for (const [blockId, otherFields] of blocks) {
          if (otherFields.get(WORKFLOW_BLOCK_DELETED)) continue
          const name = otherFields.get(WORKFLOW_BLOCK_STATE)?.name
          if (
            blockId !== id &&
            typeof name === 'string' &&
            normalizeBlockName(name) === normalizedRequestedName
          )
            return
        }
        if (block.name === trimmedName) {
          success = true
          return
        }

        fields.set(WORKFLOW_BLOCK_STATE, { ...block, name: trimmedName })

        if (block.name.trim() !== '') {
          const normalizedOld = normalizeBlockName(block.name)
          const regex = new RegExp(`<${escapeRegExp(normalizedOld)}(?=(?:>|\\.))`, 'gi')
          const replacement = `<${normalizedRequestedName}`

          rewriteWorkflowContentReferences(d, regex, replacement)
        }
        success = true
      }, YJS_ORIGINS.USER)

      return success
    },
    [doc, transactWorkflow]
  )

  const toggleBlockEnabled = useCallback(
    (id: string) => patchBlock(id, (b) => ({ ...b, enabled: !b.enabled })),
    [patchBlock]
  )

  const toggleBlockLocked = useCallback(
    (id: string) =>
      patchBlock(id, (b) => {
        const locked = !b.locked
        return { ...b, locked, data: { ...b.data, locked } }
      }),
    [patchBlock]
  )

  const setBlockAdvancedMode = useCallback(
    (id: string, advancedMode: boolean) => patchBlock(id, (b) => ({ ...b, advancedMode })),
    [patchBlock]
  )

  const toggleBlockHandles = useCallback(
    (id: string) => patchBlock(id, (b) => ({ ...b, horizontalHandles: !b.horizontalHandles })),
    [patchBlock]
  )

  const updateBlockLayoutMetrics = useCallback(
    (id: string, dimensions: { width: number; height: number }) =>
      patchBlock(id, (b) => ({
        ...b,
        layout: { ...b.layout, measuredWidth: dimensions.width, measuredHeight: dimensions.height },
      })),
    [patchBlock]
  )

  const updateNodeDimensions = useCallback(
    (id: string, dimensions: { width: number; height: number }) =>
      patchBlock(id, (b) => ({
        ...b,
        data: { ...b.data, width: dimensions.width, height: dimensions.height },
      })),
    [patchBlock]
  )

  const updateParentId = useCallback(
    (id: string, parentId: string, extent: 'parent') =>
      patchBlock(id, (block) => ({
        ...block,
        data: parentId
          ? { ...block.data, parentId, extent }
          : omit(block.data, ['parentId', 'extent', 'width', 'height']),
      })),
    [patchBlock]
  )

  const setSubBlockValue = useCallback(
    (blockId: string, subBlockId: string, value: any) => {
      if (binding?.blockId === blockId && binding.subBlockId === subBlockId)
        return binding.setValue(value)
      return transactWorkflow(
        (doc) => setWorkflowSubBlockValues(doc, [{ blockId, subBlockId, value }]),
        YJS_ORIGINS.USER
      )
    },
    [binding, transactWorkflow]
  )

  /** Batch multiple subblock value updates into a single Yjs transaction */
  const batchSetSubBlockValues = useCallback(
    (updates: Array<{ blockId: string; subBlockId: string; value: any }>) =>
      transactWorkflow((doc) => setWorkflowSubBlockValues(doc, updates), YJS_ORIGINS.USER),
    [transactWorkflow]
  )

  const addVariable = useCallback(
    (variable: Omit<Variable, 'id'>, providedId?: string) =>
      transactWorkflow(
        (workflowDoc) => addWorkflowVariable(workflowDoc, variable, providedId, YJS_ORIGINS.USER),
        YJS_ORIGINS.USER
      ) ?? '',
    [transactWorkflow]
  )

  const updateVariable = useCallback(
    (id: string, update: Partial<Omit<Variable, 'id' | 'workflowId'>>) =>
      transactWorkflow(
        (workflowDoc) => updateWorkflowVariable(workflowDoc, id, update, YJS_ORIGINS.USER),
        YJS_ORIGINS.USER
      ) ?? false,
    [transactWorkflow]
  )

  const deleteVariable = useCallback(
    (id: string) =>
      transactWorkflow(
        (workflowDoc) => deleteWorkflowVariable(workflowDoc, id, YJS_ORIGINS.USER),
        YJS_ORIGINS.USER
      ) ?? false,
    [transactWorkflow]
  )

  const duplicateVariable = useCallback(
    (id: string, providedId?: string) =>
      transactWorkflow(
        (workflowDoc) => duplicateWorkflowVariable(workflowDoc, id, providedId, YJS_ORIGINS.USER),
        YJS_ORIGINS.USER
      ) ?? null,
    [transactWorkflow]
  )

  return {
    addBlock,
    removeBlock,
    addEdge,
    removeEdge,
    updateBlockPosition,
    updateBlockName,
    toggleBlockEnabled,
    toggleBlockLocked,
    setBlockAdvancedMode,
    toggleBlockHandles,
    updateBlockLayoutMetrics,
    updateNodeDimensions,
    updateParentId,
    setSubBlockValue,
    batchSetSubBlockValues,
    addVariable,
    updateVariable,
    deleteVariable,
    duplicateVariable,
  }
}

// ---------------------------------------------------------------------------
// Convenience: combined read+write hook
// ---------------------------------------------------------------------------

export function useWorkflowDoc() {
  const blocks = useWorkflowBlocks()
  const edges = useWorkflowEdges()
  const loops = useMemo(() => generateLoopBlocks(blocks), [blocks])
  const parallels = useMemo(() => generateParallelBlocks(blocks), [blocks])
  const session = useOptionalWorkflowSession()

  return {
    // State (reactive)
    blocks,
    edges,
    loops,
    parallels,
    lastSaved: useYjsMapValue(
      session?.doc ?? null,
      YJS_KEYS.WORKFLOW,
      YJS_KEYS.LAST_SAVED,
      undefined
    ),

    updateLastSaved: () =>
      session?.transactWorkflow(
        (workflowDoc) => readWorkflowMap(workflowDoc).set(YJS_KEYS.LAST_SAVED, Date.now()),
        YJS_ORIGINS.SYSTEM
      ),
  }
}
