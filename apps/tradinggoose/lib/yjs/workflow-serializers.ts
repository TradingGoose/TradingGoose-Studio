import { isEqual } from 'lodash'
import type * as Y from 'yjs'

export const WORKFLOW_SUB_BLOCK_FIELDS = 'subBlockFields'

// A field and its optional parameter dependencies always change together.
export type ToolFields = Record<string, [value: any, parents?: [string, unknown][]]>
type ToolRows = Record<string, ToolFields>
type ToolKey =
  | []
  | [id: string, generation: number]
  | [id: string, generation: number, field: string | null]

// Removing generation n writes [id, n + 1]. Concurrent removals can only advance the generation.
export function readToolGenerations(entries: Y.Map<any>): Map<string, number> {
  const generations = new Map<string, number>()
  for (const key of entries.keys()) {
    const parts = JSON.parse(key) as ToolKey
    if (parts.length !== 2) continue
    const [id, generation] = parts
    generations.set(id, Math.max(generations.get(id) ?? 0, generation))
  }
  return generations
}

// [] holds the list UUID. Each generation has initial fields at [id, n, null] and edits at [id, n, field].
export function readToolRows(entries: Y.Map<any>): ToolRows {
  const generations = readToolGenerations(entries)
  const rows: ToolRows = Object.create(null)
  for (const [key, value] of entries) {
    const parts = JSON.parse(key) as ToolKey
    if (parts.length !== 3) continue
    const [id, generation, field] = parts
    if (generation !== (generations.get(id) ?? 0)) continue
    const seed = field === null ? value : entries.get(JSON.stringify([id, generation, null]))
    if (!seed) continue
    const fields = (rows[id] ??= { ...seed })
    if (field === null) continue
    if (value.length) fields[field] = value
    else delete fields[field]
  }
  return rows
}

export function setToolRows(entries: Y.Map<any>, rows: ToolRows, previous: ToolRows): void {
  const generations = readToolGenerations(entries)
  for (const [id, before] of Object.entries(previous)) {
    if (Object.hasOwn(rows, id) && rows[id].config[0].instanceId === before.config[0].instanceId) {
      continue
    }
    const next = (generations.get(id) ?? 0) + 1
    entries.set(JSON.stringify([id, next]), true)
    generations.set(id, next)
  }
  for (const key of entries.keys()) {
    const parts = JSON.parse(key) as ToolKey
    if (parts.length && parts[1] < (generations.get(parts[0]) ?? 0)) entries.delete(key)
  }
  for (const [id, fields] of Object.entries(rows)) {
    const generation = generations.get(id) ?? 0
    const before = previous[id]
    if (!before || before.config[0].instanceId !== fields.config[0].instanceId) {
      // Concurrent additions share defaults. Explicit edits occupy their own map keys.
      entries.set(JSON.stringify([id, generation, null]), fields)
      continue
    }
    for (const field of new Set([...Object.keys(before), ...Object.keys(fields)])) {
      if (!isEqual(before[field], fields[field])) {
        entries.set(JSON.stringify([id, generation, field]), fields[field] ?? [])
      }
    }
  }
}
