import { describe, expect, it } from 'vitest'
import { buildInputsFromToolParams, resolveOutputType } from './utils'

it('maps nullable inputs to scalar controls without deriving ownership from requiredness', () => {
  expect(
    buildInputsFromToolParams({
      date: { type: ['string', 'null'] },
      limit: { type: ['number', 'null'], required: false },
      count: { type: 'number', required: true },
      secret: { type: 'string', visibility: 'user-only' },
      hidden: { type: 'string', visibility: 'hidden' },
    })
  ).toEqual({
    date: { type: 'string', required: false, visibility: 'user-or-llm' },
    limit: { type: 'number', required: false, visibility: 'user-or-llm' },
    count: { type: 'number', required: true, visibility: 'user-or-llm' },
    secret: { type: 'string', required: false, visibility: 'user-only' },
  })
})

describe('resolveOutputType', () => {
  it('preserves nested object fields in the runtime output type map', () => {
    expect(
      resolveOutputType({
        payload: {
          type: 'object',
          description: 'Schema metadata, not an output field',
          properties: {
            type: { type: 'string' },
            properties: {
              type: 'object',
              properties: { count: { type: 'number' } },
            },
            snapshot: { type: 'object' },
          },
        },
        empty: { type: 'object', properties: {} },
      })
    ).toEqual({
      payload: { type: 'string', properties: { count: 'number' }, snapshot: 'object' },
      empty: {},
    })
  })

  it('keeps primitive, file, and opaque object outputs unchanged', () => {
    expect(
      resolveOutputType({
        text: 'string',
        count: { type: 'number', description: 'Count' },
        data: { type: 'json' },
        opaque: { type: 'object' },
        files: { type: 'files' },
        listing: { type: 'listingIdentity' },
      })
    ).toEqual({
      text: 'string',
      count: 'number',
      data: 'json',
      opaque: 'object',
      files: 'files',
      listing: 'listingIdentity',
    })
  })
})
