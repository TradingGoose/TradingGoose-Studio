import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { billingFeatureIconNames, isBillingFeatureIcon } from './feature-icons'

it('offers exactly the canonical symbols that the pricing page can render', () => {
  const sprite = readFileSync(require.resolve('lucide-static/sprite.svg'), 'utf8')
  const symbols = Array.from(sprite.matchAll(/<symbol id="([^"]+)"/g), (match) => match[1])

  expect(billingFeatureIconNames).toEqual(symbols.sort())
  expect(isBillingFeatureIcon('circle-question-mark')).toBe(true)
  expect(isBillingFeatureIcon('circle-help')).toBe(false)
})
