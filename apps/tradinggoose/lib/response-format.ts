import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('ResponseFormatUtils')

// Type definitions for component data structures
export interface Field {
  name: string
  type: string
  description?: string
}

/**
 * Helper function to extract fields from JSON Schema
 */
export function extractFieldsFromSchema(schema: any): Field[] {
  if (!schema || typeof schema !== 'object') {
    return []
  }

  const schemaObj = schema.schema || schema
  if (!schemaObj || !schemaObj.properties || typeof schemaObj.properties !== 'object') {
    return []
  }

  // Extract fields from schema properties
  return Object.entries(schemaObj.properties).map(([name, prop]: [string, any]) => {
    // Handle array format like ['string', 'array']
    if (Array.isArray(prop)) {
      return {
        name,
        type: prop.includes('array') ? 'array' : prop[0] || 'string',
        description: undefined,
      }
    }

    // Handle object format like { type: 'string', description: '...' }
    return {
      name,
      type: prop.type || 'string',
      description: prop.description,
    }
  })
}

/**
 * Helper function to safely parse response format
 * Handles both string and object formats
 */
export function parseResponseFormatSafely(responseFormatValue: any, blockId: string): any {
  if (!responseFormatValue) {
    return null
  }

  try {
    if (typeof responseFormatValue === 'string') {
      const trimmedValue = responseFormatValue.trim()
      if (!trimmedValue || (trimmedValue.startsWith('<') && trimmedValue.includes('>'))) {
        return null
      }
      return JSON.parse(trimmedValue)
    }
    return responseFormatValue
  } catch {
    logger.warn(`Failed to parse response format for block ${blockId}`)
    return null
  }
}

/**
 * Extract block ID from output ID
 */
export function extractBlockIdFromOutputId(outputId: string): string {
  const separatorIndex = outputId.indexOf('_')
  return separatorIndex === -1 ? outputId : outputId.slice(0, separatorIndex)
}

/**
 * Extract path from output ID after the block ID
 */
export function extractPathFromOutputId(outputId: string, blockId: string): string {
  return outputId.substring(blockId.length + 1)
}

export function traverseObjectPath(value: any, path: string): any {
  if (!path) return value
  for (const key of path.split('.')) value = value?.[key]
  return value
}
