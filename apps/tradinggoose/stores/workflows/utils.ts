import type { BlockState } from '@/stores/workflows/workflow/types'

export function getToolParameterFieldPrefix(toolInputId: string): string {
  return `${toolInputId}-tool-`
}

/**
 * Normalizes a block name for comparison by converting to lowercase and removing spaces
 * @param name - The block name to normalize
 * @returns The normalized name
 */
export function normalizeBlockName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, '')
}

export function isSingleInstanceTrigger(type: string): boolean {
  return ['api_trigger', 'input_trigger', 'manual_trigger', 'chat_trigger'].includes(type)
}

/**
 * Generates a unique block name by finding the highest number suffix among existing blocks
 * with the same base name and incrementing it
 * @param baseName - The base name for the block (e.g., "API 1", "Agent", "Loop 3")
 * @param existingBlocks - Record of existing blocks to check against
 * @returns A unique block name with an appropriate number suffix
 */
export function getUniqueBlockName(baseName: string, existingBlocks: Record<string, any>): string {
  const baseNameMatch = baseName.match(/^(.*?)(\s+\d+)?$/)
  const namePrefix = baseNameMatch ? baseNameMatch[1].trim() : baseName

  const normalizedBase = normalizeBlockName(namePrefix)

  const existingNumbers = Object.values(existingBlocks)
    .filter((block) => {
      const blockNameMatch = block.name?.match(/^(.*?)(\s+\d+)?$/)
      const blockPrefix = blockNameMatch ? blockNameMatch[1].trim() : block.name
      return blockPrefix && normalizeBlockName(blockPrefix) === normalizedBase
    })
    .map((block) => {
      const match = block.name?.match(/(\d+)$/)
      return match ? Number.parseInt(match[1], 10) : 0
    })

  const maxNumber = existingNumbers.length > 0 ? Math.max(...existingNumbers) : 0
  const names = new Set(
    Object.values(existingBlocks).map((block) => normalizeBlockName(block.name ?? ''))
  )
  let nextNumber = maxNumber + 1
  while (names.has(normalizeBlockName(`${namePrefix} ${nextNumber}`)))
    nextNumber = Number.isSafeInteger(nextNumber + 1) ? nextNumber + 1 : 1
  return `${namePrefix} ${nextNumber}`
}

/**
 * Returns blocks, optionally filtered to a single block.
 */
export function mergeSubblockState(
  blocks: Record<string, BlockState>,
  workflowId?: string,
  blockId?: string
): Record<string, BlockState> {
  if (blockId) {
    return blocks[blockId] ? { [blockId]: blocks[blockId] } : {}
  }
  return blocks
}

/** Async version of mergeSubblockState. */
export async function mergeSubblockStateAsync(
  blocks: Record<string, BlockState>,
  workflowId?: string,
  blockId?: string
): Promise<Record<string, BlockState>> {
  return mergeSubblockState(blocks, workflowId, blockId)
}
