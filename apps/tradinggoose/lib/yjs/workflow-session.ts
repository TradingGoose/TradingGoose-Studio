/**
 * Workflow Session Document Contract
 *
 * Defines the top-level Yjs collections for a collaborative workflow session
 * and provides helpers to read/write the live workflow state.
 *
 * Top-level collections:
 *   - "workflow" (Y.Map) — edges, direction, and save timestamp
 *   - "subBlockFields" (Y.Map) — one shared map per block for its structure and editable fields
 *   - "variables" (Y.Map) — per-workflow variable records keyed by variable id
 *   - "metadata"  (Y.Map) — session-level workflow metadata
 */

import type { Edge } from '@xyflow/react'
import { isEqual, omit, pickBy } from 'lodash'
import { v5 as uuidv5 } from 'uuid'
import * as Y from 'yjs'
import { resolveStoredDateValue } from '@/lib/time-format'
import { readBlockOutputs } from '@/lib/workflows/block-outputs'
import { YJS_ORIGINS } from '@/lib/yjs/transaction-origins'
import {
  readToolGenerations,
  readToolRows,
  readWorkflowSubBlockFieldsMap,
  setToolRows,
  TOOL_LIST_ID,
  type ToolFields,
  WORKFLOW_BLOCK_DELETED,
  WORKFLOW_BLOCK_STATE,
  WorkflowGraphConflictError,
} from '@/lib/yjs/workflow-serializers'
import { getBlock } from '@/blocks/registry'
import { resolveOutputType } from '@/blocks/utils'
import type {
  BlockState,
  Loop,
  Parallel,
  WorkflowDirection,
} from '@/stores/workflows/workflow/types'
import {
  generateLoopBlocks,
  generateParallelBlocks,
  getWorkflowGraphIssue,
} from '@/stores/workflows/workflow/utils'
import {
  getInitialToolParams,
  getToolParameterParents,
  getToolParametersConfig,
  TOOL_SELECTION_DEFAULTS,
} from '@/tools/params'

export { readWorkflowSubBlockFieldsMap }

// ---------------------------------------------------------------------------
// Yjs map key constants (avoids stringly-typed keys across the codebase)
// ---------------------------------------------------------------------------

export const YJS_KEYS = {
  WORKFLOW: 'workflow',
  VARIABLES: 'variables',
  METADATA: 'metadata',
  EDGES: 'edges',
  DIRECTION: 'direction',
  LAST_SAVED: 'lastSaved',
} as const

// ---------------------------------------------------------------------------
// Top-level map accessors
// ---------------------------------------------------------------------------

export function readWorkflowMap(doc: Y.Doc): Y.Map<any> {
  return doc.getMap(YJS_KEYS.WORKFLOW)
}

export function getVariablesMap(doc: Y.Doc): Y.Map<any> {
  return doc.getMap(YJS_KEYS.VARIABLES)
}

export function readWorkflowBlocks(doc: Y.Doc): Record<string, BlockState> {
  return Object.fromEntries(
    Array.from(readWorkflowSubBlockFieldsMap(doc))
      .filter(([, fields]) => !fields.get(WORKFLOW_BLOCK_DELETED))
      .map(([id, fields]) => [id, fields.get(WORKFLOW_BLOCK_STATE)])
  )
}

export function getToolInputFields(blockType: string) {
  return getBlock(blockType)?.subBlocks.filter(({ type }) => type === 'tool-input') ?? []
}

export function setWorkflowBlock(
  doc: Y.Doc,
  blockId: string,
  block: BlockState,
  format: WorkflowFormat = 'runtime'
): Y.Map<any> {
  const fields = readWorkflowSubBlockFieldsMap(doc)
  let blockFields = fields.get(blockId)
  let instanceId = blockFields
    ? blockFields.get(WORKFLOW_BLOCK_DELETED)
      ? undefined
      : blockFields.get(WORKFLOW_BLOCK_STATE)?.data?.instanceId
    : format === 'storage'
      ? block.data?.instanceId
      : undefined
  if (typeof instanceId !== 'string' || !instanceId) instanceId = crypto.randomUUID()
  block = { ...block, data: { ...block.data, instanceId } }
  if (!blockFields || blockFields.get(WORKFLOW_BLOCK_DELETED)) {
    blockFields = new Y.Map<any>()
    fields.set(blockId, blockFields)
  }
  if (!isEqual(blockFields.get(WORKFLOW_BLOCK_STATE), block))
    blockFields.set(WORKFLOW_BLOCK_STATE, block)
  for (const id of blockFields.keys()) {
    if (id !== WORKFLOW_BLOCK_STATE && !Object.hasOwn(block.subBlocks ?? {}, id))
      blockFields.delete(id)
  }
  for (const { id } of getToolInputFields(block.type)) {
    if (!(blockFields.get(id) instanceof Y.Map)) {
      blockFields.set(id, new Y.Map([[TOOL_LIST_ID, crypto.randomUUID()]]))
    }
  }
  return blockFields
}

export function getMetadataMap(doc: Y.Doc): Y.Map<any> {
  return doc.getMap(YJS_KEYS.METADATA)
}

function isWorkflowTextField(blockType: string, subBlockId: string): boolean | undefined {
  const variants = getBlock(blockType)?.subBlocks.filter(({ id }) => id === subBlockId)
  // An atomic widget variant makes the whole field atomic across widget changes.
  return variants?.length
    ? variants.every(
        (variant) =>
          (variant.type === 'short-input' && variant.inputType !== 'number') ||
          variant.type === 'long-input' ||
          variant.type === 'code'
      )
    : undefined
}

function assignToolInstanceIds(tools: any[], blockId: string, fieldId: string): any[] {
  const owners = new Map<string, number>()
  tools.forEach((tool, index) => {
    const id = tool.instanceId
    if (typeof id === 'string' && id && !owners.has(id)) owners.set(id, index)
  })
  return tools.map((tool, index) => {
    if (owners.get(tool.instanceId) === index) return tool
    let instanceId = uuidv5(JSON.stringify([blockId, fieldId, index, tool.toolId]), uuidv5.URL)
    while (owners.has(instanceId)) instanceId += '-'
    owners.set(instanceId, index)
    return { ...tool, instanceId }
  })
}

function encodeToolFields(
  tool: Record<string, any>,
  order: number,
  previous?: ToolFields
): ToolFields {
  const { isExpanded, usageControl, ...config } = tool
  const fields: ToolFields = { order: [order], config: [config] }
  if (Object.hasOwn(tool, 'isExpanded')) fields.isExpanded = [isExpanded]
  if (Object.hasOwn(tool, 'usageControl')) fields.usageControl = [usageControl]
  const params = config.params
  if (!params || typeof params !== 'object' || Array.isArray(params)) return fields

  config.params = {}
  const previousParams = previous && decodeToolFields(previous).params
  const block = getBlock(tool.type)
  const parameterConfig =
    block?.tools.access.includes(tool.toolId) && block.subBlocks.some((s) => s.dependsOn)
      ? getToolParametersConfig(tool.toolId, block, { ...params, operation: tool.operation })
      : null
  for (const [key, value] of Object.entries(params)) {
    const field = `param:${key}`
    const stored = previous?.[field]
    // Unrelated writes echo hidden selections as ''. Preserve their original binding.
    const parentsChanged = stored?.[1]?.some(
      ([id]) => !isEqual(previousParams[id] ?? null, params[id] ?? null)
    )
    if (stored && !parentsChanged && isEqual(previousParams[key], value)) {
      fields[field] = stored
      continue
    }
    const parents = getToolParameterParents(
      parameterConfig?.userInputParameters.find((param) => param.id === key),
      params
    )
    fields[field] = parents.length && value !== '' ? [value, parents] : [value]
  }
  return fields
}

function decodeToolFields(fields: ToolFields) {
  const tool = { ...fields.config[0] }
  if (fields.isExpanded) tool.isExpanded = fields.isExpanded[0]
  if (fields.usageControl) tool.usageControl = fields.usageControl[0]
  const params = Object.create(null)
  function readParam(key: string): any {
    if (Object.hasOwn(params, key)) return params[key]
    const entry = fields[`param:${key}`]
    if (!entry) return undefined
    const [value, parents] = entry
    params[key] = ''
    if (!parents || parents.every(([id, expected]) => isEqual(readParam(id) ?? null, expected))) {
      params[key] = value
    }
    return params[key]
  }
  for (const key of Object.keys(fields)) {
    if (key.startsWith('param:')) readParam(key.slice(6))
  }
  if (Object.keys(params).length) tool.params = { ...params }
  return tool
}

type WorkflowFormat = 'runtime' | 'storage'
// Storage lists untouched fields by instance ID. A saved reset can equal the catalog default.
type StoredToolDefaults = Record<string, string[]>
type StoredSubBlock = BlockState['subBlocks'][string] & { toolDefaults?: StoredToolDefaults }

function readTools(entries: Y.Map<any>, storedDefaults?: StoredToolDefaults) {
  const defaults: Record<string, ToolFields> | undefined = storedDefaults && Object.create(null)
  return Object.entries(readToolRows(entries, defaults))
    .sort(([idA, a], [idB, b]) => a.order[0] - b.order[0] || idA.localeCompare(idB))
    .map(([id, fields]) => {
      const tool = decodeToolFields(fields)
      if (storedDefaults && defaults?.[id])
        storedDefaults[tool.instanceId] = Object.keys(defaults[id])
      return tool
    })
}

export function createBuiltinToolInstanceId(
  doc: Y.Doc,
  blockId: string,
  fieldId: string,
  type: string
): string {
  const entries = readWorkflowSubBlockFieldsMap(doc).get(blockId)?.get(fieldId)
  if (!(entries instanceof Y.Map)) throw new Error('Workflow tool list is missing')
  const slot = `builtin:${type}`
  const generation = readToolGenerations(entries).get(slot) ?? 0
  // Peers share the list ID. A rebuilt list gets a fresh ID even if it has no tombstones.
  return `${slot}:${entries.get(TOOL_LIST_ID)}:${generation}`
}

function getToolDefaultFields(fields: ToolFields): ToolFields {
  const { type, toolId, operation } = fields.config[0]
  const block = getBlock(type)
  const config = block?.tools?.access.includes(toolId)
    ? getToolParametersConfig(toolId, block, { operation })
    : null
  const params = getInitialToolParams(config?.userInputParameters ?? [])
  const defaults: Record<string, unknown> = { ...TOOL_SELECTION_DEFAULTS }
  for (const [id, value] of Object.entries(params)) defaults[`param:${id}`] = value
  // A matching value under different parent settings is still a configured selection.
  return pickBy(
    fields,
    ([value, parents], key) =>
      Object.hasOwn(defaults, key) &&
      isEqual(value, defaults[key]) &&
      (!parents || parents.every(([id, expected]) => isEqual(params[id] ?? null, expected)))
  )
}

function setTools(entries: Y.Map<any>, tools: any[], storedDefaults?: StoredToolDefaults) {
  const previous = readToolRows(entries)
  const defaults: Record<string, ToolFields> = Object.create(null)
  const rows = Object.fromEntries(
    tools.map((tool, order) => {
      const slot = `builtin:${tool.type}`
      const id = tool.instanceId.startsWith(`${slot}:`) ? slot : tool.instanceId
      const before = previous[id]
      const sameInstance = before?.config[0].instanceId === tool.instanceId
      const encoded = encodeToolFields(tool, order, sameInstance ? before : undefined)
      if (!sameInstance) {
        const names = storedDefaults?.[tool.instanceId]
        if (Array.isArray(names))
          defaults[id] = pickBy(encoded, (_, field) => names.includes(field))
        else if (!storedDefaults) defaults[id] = getToolDefaultFields(encoded)
      }
      return [id, encoded]
    })
  )
  setToolRows(entries, rows, previous, defaults)
}

function readFieldValue(field: any, storedDefaults?: StoredToolDefaults) {
  if (field instanceof Y.Text) return field.toString()
  if (field instanceof Y.Map) return readTools(field, storedDefaults)
  return field
}

export function readWorkflowSubBlockFieldValue(
  doc: Y.Doc,
  blockId: string,
  subBlockId: string
): any {
  if (subBlockId === WORKFLOW_BLOCK_STATE || subBlockId === WORKFLOW_BLOCK_DELETED) return undefined
  const fields = readWorkflowSubBlockFieldsMap(doc).get(blockId)
  return fields?.get(WORKFLOW_BLOCK_DELETED) ? undefined : readFieldValue(fields?.get(subBlockId))
}

export function readWorkflowTextField(
  doc: Y.Doc,
  blockId: string,
  subBlockId: string
): Y.Text | null {
  const fields = readWorkflowSubBlockFieldsMap(doc).get(blockId)
  const value = fields?.get(WORKFLOW_BLOCK_DELETED) ? undefined : fields?.get(subBlockId)
  return value instanceof Y.Text ? value : null
}

export function setWorkflowSubBlockValues(
  doc: Y.Doc,
  updates: Array<{
    blockId: string
    subBlockId: string
    value: any
    collaborative?: boolean
    toolDefaults?: StoredToolDefaults
  }>
): void {
  const fieldsByBlock = readWorkflowSubBlockFieldsMap(doc)
  for (const { blockId, subBlockId, value, collaborative, toolDefaults } of updates) {
    if (subBlockId === WORKFLOW_BLOCK_STATE || subBlockId === WORKFLOW_BLOCK_DELETED)
      throw new Error('Reserved workflow field ID')
    const fields = fieldsByBlock.get(blockId)
    if (!fields || fields.get(WORKFLOW_BLOCK_DELETED)) continue
    const block = fields.get(WORKFLOW_BLOCK_STATE) as BlockState
    const existing = fields.get(subBlockId)
    let next = value
    if (
      typeof value === 'string' &&
      (isWorkflowTextField(block.type, subBlockId) ?? collaborative ?? existing instanceof Y.Text)
    ) {
      if (existing instanceof Y.Text) {
        if (existing.toString() !== value) {
          existing.delete(0, existing.length)
          existing.insert(0, value)
        }
        continue
      }
      next = new Y.Text(value)
    } else if (getToolInputFields(block.type).some(({ id }) => id === subBlockId)) {
      if (!(existing instanceof Y.Map)) throw new Error('Workflow tool list is missing')
      const tools = typeof value === 'string' ? JSON.parse(value.trim() || '[]') : (value ?? [])
      if (
        !Array.isArray(tools) ||
        !tools.every((row) => row && typeof row === 'object' && !Array.isArray(row))
      ) {
        throw new Error('Workflow tool list must contain tool records')
      }
      doc.transact(() =>
        setTools(existing, assignToolInstanceIds(tools, blockId, subBlockId), toolDefaults)
      )
      continue
    } else if (fields.has(subBlockId) && isEqual(existing, value)) {
      continue
    }
    fields.set(subBlockId, next)
  }
}

export function materializeWorkflowBlockFields(
  fields: Y.Map<any> | undefined,
  format: WorkflowFormat = 'runtime'
): BlockState | null {
  if (!fields || fields.get(WORKFLOW_BLOCK_DELETED)) return null
  const block = fields.get(WORKFLOW_BLOCK_STATE) as BlockState
  let nextBlock = block
  let valuesChanged = false
  for (const [subBlockId, field] of fields) {
    if (subBlockId === WORKFLOW_BLOCK_STATE || subBlockId === WORKFLOW_BLOCK_DELETED) continue
    const defaults: StoredToolDefaults | undefined =
      format === 'storage' && field instanceof Y.Map ? Object.create(null) : undefined
    const value = readFieldValue(field, defaults)
    const hasDefaults = defaults && Object.keys(defaults).length > 0
    const changed = !isEqual(block.subBlocks?.[subBlockId]?.value, value)
    if (!changed && !hasDefaults) continue
    valuesChanged ||= changed
    if (nextBlock === block) nextBlock = { ...block, subBlocks: { ...block.subBlocks } }
    nextBlock.subBlocks[subBlockId] = {
      ...block.subBlocks?.[subBlockId],
      id: subBlockId,
      value,
      ...(hasDefaults && { toolDefaults: defaults }),
    }
  }
  if (valuesChanged) {
    nextBlock.outputs = resolveOutputType(
      readBlockOutputs(block.type, nextBlock.subBlocks, block.triggerMode === true)
    )
  }
  return nextBlock
}

export function materializeWorkflowFields(
  subBlockFields: Y.Map<Y.Map<any>>,
  format: WorkflowFormat = 'runtime'
): Record<string, BlockState> {
  // Map iteration can differ between peers. React Flow needs parents before their children.
  const remaining = new Set([...subBlockFields.keys()].sort())
  const blocks = new Map<string, BlockState>()
  function addBlock(id: string) {
    if (!remaining.delete(id)) return
    const block = materializeWorkflowBlockFields(subBlockFields.get(id), format)
    if (!block) return
    if (block.data?.parentId) addBlock(block.data.parentId)
    blocks.set(id, block)
  }
  for (const id of remaining) addBlock(id)
  return Object.fromEntries(blocks)
}

// ---------------------------------------------------------------------------
// Workflow snapshot types
// ---------------------------------------------------------------------------

export interface WorkflowSnapshot {
  direction?: WorkflowDirection
  blocks: Record<string, BlockState>
  edges: Edge[]
  loops: Record<string, Loop>
  parallels: Record<string, Parallel>
  lastSaved?: string | number
}

export function createWorkflowSnapshot(partial: Partial<WorkflowSnapshot> = {}): WorkflowSnapshot {
  return {
    ...(partial.direction !== undefined ? { direction: partial.direction } : {}),
    blocks: partial.blocks ?? {},
    edges: partial.edges ?? [],
    loops: partial.loops ?? {},
    parallels: partial.parallels ?? {},
    lastSaved: partial.lastSaved,
  }
}

// ---------------------------------------------------------------------------
// Workflow read/write helpers
// ---------------------------------------------------------------------------

/**
 * Returns a snapshot with loop and parallel settings derived from materialized
 * block values, so concurrent Yjs updates cannot leave execution settings stale.
 *
 * The returned data references the underlying Y.Map values directly.
 * **Callers must treat the result as read-only.** If you need to mutate
 * any field, use `readWorkflowSnapshotCloned` instead.
 */
export function readWorkflowSnapshot(
  doc: Y.Doc,
  format: WorkflowFormat = 'runtime'
): WorkflowSnapshot {
  const wMap = readWorkflowMap(doc)
  const subBlockFields = readWorkflowSubBlockFieldsMap(doc)
  const blocks = materializeWorkflowFields(subBlockFields, format)

  return createWorkflowSnapshot({
    direction: wMap.get(YJS_KEYS.DIRECTION),
    blocks,
    edges: wMap.get(YJS_KEYS.EDGES),
    loops: generateLoopBlocks(blocks),
    parallels: generateParallelBlocks(blocks),
    lastSaved: wMap.get(YJS_KEYS.LAST_SAVED),
  })
}

/**
 * Like `readWorkflowSnapshot`, but deep-clones the mutable collections so the
 * caller can safely mutate the returned data.
 */
export function readWorkflowSnapshotCloned(doc: Y.Doc): WorkflowSnapshot {
  return structuredClone(readWorkflowSnapshot(doc))
}

/**
 * Applies a full workflow state to the Yjs document inside a single
 * transaction. Optional lastSaved is only written when present so callers can
 * do partial updates by omitting it.
 *
 * @param origin - Yjs transaction origin tag (defaults to `'system'`)
 */
export function setWorkflowState(
  doc: Y.Doc,
  state: WorkflowSnapshot,
  origin?: string,
  format: WorkflowFormat = 'runtime'
): void {
  const issue = getWorkflowGraphIssue(state.blocks, state.edges)
  if (issue) throw new WorkflowGraphConflictError(issue)
  doc.transact(() => {
    const wMap = readWorkflowMap(doc)
    const subBlockFields = readWorkflowSubBlockFieldsMap(doc)
    if (state.direction !== undefined && wMap.get(YJS_KEYS.DIRECTION) !== state.direction)
      wMap.set(YJS_KEYS.DIRECTION, state.direction)
    for (const [blockId, fields] of subBlockFields) {
      // Keep field identities so delayed peer edits survive deletion undo.
      if (!Object.hasOwn(state.blocks, blockId) && !fields.get(WORKFLOW_BLOCK_DELETED))
        fields.set(WORKFLOW_BLOCK_DELETED, true)
    }
    for (const [blockId, block] of Object.entries(state.blocks)) {
      let subBlocks = block.subBlocks
      for (const { id, type } of getToolInputFields(block.type)) {
        if (!subBlocks[id]) subBlocks = { ...subBlocks, [id]: { id, type, value: [] } }
      }
      const updates = Object.entries<StoredSubBlock>(subBlocks).map(([subBlockId, subBlock]) => {
        if (Object.hasOwn(subBlock, 'toolDefaults')) {
          if (subBlocks === block.subBlocks) subBlocks = { ...subBlocks }
          subBlocks[subBlockId] = omit(subBlock, 'toolDefaults')
        }
        return {
          blockId,
          subBlockId,
          value: subBlock.value,
          toolDefaults: format === 'storage' ? (subBlock.toolDefaults ?? {}) : undefined,
        }
      })
      const structure = subBlocks === block.subBlocks ? block : { ...block, subBlocks }
      setWorkflowBlock(doc, blockId, structure, format)
      setWorkflowSubBlockValues(doc, updates)
    }
    if (!isEqual(wMap.get(YJS_KEYS.EDGES), state.edges)) wMap.set(YJS_KEYS.EDGES, state.edges)
    if (state.lastSaved !== undefined) wMap.set(YJS_KEYS.LAST_SAVED, state.lastSaved)
  }, origin ?? YJS_ORIGINS.SYSTEM)
}

export function replaceWorkflowDocumentState(
  doc: Y.Doc,
  workflowState: WorkflowSnapshot,
  variables?: Record<string, any>
): void {
  setWorkflowState(doc, workflowState, YJS_ORIGINS.SYSTEM)

  if (variables !== undefined) {
    setVariables(doc, variables, YJS_ORIGINS.SYSTEM)
  }
}

// ---------------------------------------------------------------------------
// Variable read/write helpers
// ---------------------------------------------------------------------------

/**
 * Returns a plain-object copy of all variables currently stored in the Yjs
 * document, keyed by variable id.
 */
export function getVariablesSnapshot(doc: Y.Doc): Record<string, any> {
  return Object.fromEntries(getVariablesMap(doc))
}

/**
 * Replaces the entire variables map in the Yjs document.  The map is cleared
 * first so that deleted variables are removed.
 *
 * @param origin - Yjs transaction origin tag (defaults to `'system'`)
 */
export function setVariables(doc: Y.Doc, variables: Record<string, any>, origin?: string): void {
  doc.transact(() => {
    const vMap = getVariablesMap(doc)
    vMap.clear()
    for (const [key, value] of Object.entries(variables)) {
      vMap.set(key, value)
    }
  }, origin ?? YJS_ORIGINS.SYSTEM)
}

// ---------------------------------------------------------------------------
// Combined doc -> persisted state helper
// ---------------------------------------------------------------------------

/**
 * Materializes the workflow and its variables for persistence.
 */
export function extractPersistedStateFromDoc(doc: Y.Doc, format: WorkflowFormat = 'runtime') {
  const snapshot = readWorkflowSnapshot(doc, format)
  const variables = getVariablesSnapshot(doc)
  const lastSaved = resolveStoredDateValue(snapshot.lastSaved)?.getTime() ?? Date.now()

  return {
    ...snapshot,
    variables,
    lastSaved,
  }
}
