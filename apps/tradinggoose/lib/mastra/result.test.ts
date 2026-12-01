import { expect, it } from 'vitest'
import {
  assertNativeCompletion,
  getInferenceFacts,
  getNativeFinalText,
  withInferenceFacts,
} from './result'

it('rejects unfinished native tool loops while accepting final model answers', () => {
  expect(() => assertNativeCompletion({ finishReason: 'tool-calls' })).toThrow('tool-calls')
  for (const finishReason of ['stop', 'length'])
    expect(() => assertNativeCompletion({ finishReason })).not.toThrow()
})

it.each(['', ' \n\t '])(
  'rejects a blank final answer despite earlier native commentary (%j)',
  (text) => {
    const result = {
      text: `Intermediate commentary${text}`,
      steps: [{ text: 'Intermediate commentary' }, { text }],
    }
    expect(() => getNativeFinalText(result)).toThrow('final answer')
  }
)

it('requires a final native step and returns its exact untrimmed answer', () => {
  expect(() => getNativeFinalText({ steps: [] })).toThrow('final answer')
  const text = ' \nFinal answer\t\n'
  expect(getNativeFinalText({ steps: [{ text: 'Intermediate commentary' }, { text }] })).toBe(text)
})

it('requires an own private brand while retaining ordinary completion copies', () => {
  const facts = {
    tokens: { total: 5 },
    cost: { status: 'unavailable' as const },
    generatedFields: [],
  }
  const output = withInferenceFacts({ business: true }, facts)
  const inherited = Object.create(output)
  expect(getInferenceFacts(inherited)).toBeUndefined()
  expect(getInferenceFacts({ ...output })).toBe(facts)
  expect(getInferenceFacts(Object.assign({}, output))).toBe(facts)
  const cold = JSON.parse(JSON.stringify(output))
  expect(cold).toEqual({ business: true })
  expect(getInferenceFacts(cold)).toBeUndefined()
})
