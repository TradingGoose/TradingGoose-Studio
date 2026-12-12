import { expect, it } from 'vitest'
import { isOrganizationSsoEnabled } from './access'

it.each([
  [true, undefined, false],
  [true, { ownerType: 'user', canConfigureSso: true }, false],
  [true, { ownerType: 'organization', canConfigureSso: true }, true],
  [true, { ownerType: 'organization', canConfigureSso: false }, false],
  [false, undefined, true],
] as const)('SSO entitlement (billing=%s, tier=%j) is %s', (billing, tier, expected) => {
  expect(isOrganizationSsoEnabled(billing, tier)).toBe(expected)
})
