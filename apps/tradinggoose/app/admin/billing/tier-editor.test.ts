import { describe, expect, it } from 'vitest'
import { getPublicCopy } from '@/i18n/public-copy'
import {
  buildTierMutationInput,
  getConfiguredLimitSummary,
  getTierFormValues,
  getTierStatusOptions,
} from './tier-editor'

const copy = getPublicCopy('en').admin.billing

describe('tier editor lifecycle contracts', () => {
  it('keeps the selected icons and feature order through preview, save and reload', () => {
    const rows = [
      { key: 1, icon: 'telescope', text: '  Priority support  ' },
      { key: 5, icon: 'rocket', text: 'Priority support' },
    ]
    const form = new FormData()
    form.set('displayName', 'Pro')
    form.set('description', 'Pro tier')
    form.set('monthlyPriceUsd', '19.50')
    form.set('includedUsageLimitUsd', '0')
    form.set('isPublic', 'on')
    const preview = getTierFormValues(form, rows)
    const saved = buildTierMutationInput(form, preview.pricingFeatures)
    const features = [
      { icon: 'telescope', text: 'Priority support' },
      { icon: 'rocket', text: 'Priority support' },
    ]
    expect(preview.monthlyPriceUsd).toBe('19.50')
    expect(saved).toMatchObject({
      pricingFeatures: features,
      monthlyPriceUsd: 19.5,
      yearlyPriceUsd: null,
      includedUsageLimitUsd: 0,
      isPublic: true,
      isDefault: false,
    })
    const reloaded = getTierFormValues({ ...saved, id: 'pro', subscriptionCount: 0 })
    expect(reloaded.pricingFeatures).toEqual(features.map((feature, key) => ({ ...feature, key })))
    form.set('storageLimitGb', '3.5')
    expect(() => buildTierMutationInput(form, rows)).toThrow('storageLimitGb')
  })

  it('removes draft from the status choices after activation', () => {
    expect(getTierStatusOptions(copy, false).map(({ value }) => value)).toEqual([
      'active',
      'archived',
    ])
  })

  it('counts the optional workflow timeout without requiring it', () => {
    const defaults = getTierFormValues()

    expect(getConfiguredLimitSummary(defaults)).toEqual({ count: 0, total: 8 })
    expect(
      getConfiguredLimitSummary({ ...defaults, workflowExecutionTimeLimitSeconds: '60' })
    ).toEqual({ count: 1, total: 8 })
  })
})
