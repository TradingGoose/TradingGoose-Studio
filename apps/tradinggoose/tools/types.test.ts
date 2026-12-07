import { expectTypeOf, it } from 'vitest'
import type { ToolConfig } from '@/tools/types'

it('accepts scalar required parameters and optional nullable parameters', () => {
  expectTypeOf<{ type: 'string'; required: true }>().toMatchTypeOf<ToolConfig['params'][string]>()
  expectTypeOf<{
    type: ['string' | 'number' | 'boolean' | 'object' | 'array', 'null']
  }>().toMatchTypeOf<ToolConfig['params'][string]>()
  expectTypeOf<{
    type: ['string' | 'number' | 'boolean' | 'object' | 'array', 'null']
    required: false
  }>().toMatchTypeOf<ToolConfig['params'][string]>()
})

it('rejects required nullable ToolConfig declarations during type checking', () => {
  expectTypeOf<{ type: ['string', 'null']; required: true }>().not.toMatchTypeOf<
    ToolConfig['params'][string]
  >()
  expectTypeOf<{ type: ['number', 'null']; required: true }>().not.toMatchTypeOf<
    ToolConfig['params'][string]
  >()
  expectTypeOf<{ type: ['boolean', 'null']; required: true }>().not.toMatchTypeOf<
    ToolConfig['params'][string]
  >()
  expectTypeOf<{ type: ['object', 'null']; required: true }>().not.toMatchTypeOf<
    ToolConfig['params'][string]
  >()
  expectTypeOf<{ type: ['array', 'null']; required: true }>().not.toMatchTypeOf<
    ToolConfig['params'][string]
  >()
})
