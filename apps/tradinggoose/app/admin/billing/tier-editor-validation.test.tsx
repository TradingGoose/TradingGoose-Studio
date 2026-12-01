/** @vitest-environment jsdom */
import { act, type FormEvent, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { getPublicCopy } from '@/i18n/public-copy'
import {
  DEFAULT_TIER_EDITOR_SECTIONS,
  getTierFormValues,
  TierEditorFormSurface,
} from './tier-editor'

it('reveals collapsed invalid fields before the browser reports validation', async ({
  onTestFinished,
}) => {
  const values = {
    ...getTierFormValues(),
    displayName: 'Pro',
    description: 'Pro tier',
    pricingFeatures: [{ key: 0, text: 'Priority support', icon: '' }],
  }
  const submit = vi.fn((event: FormEvent) => event.preventDefault())
  function Editor() {
    const [sections, setSections] = useState({
      ...DEFAULT_TIER_EDITOR_SECTIONS,
      general: false,
      pricing: false,
    })
    return (
      <TierEditorFormSurface
        copy={getPublicCopy('en').admin.billing}
        locale='en'
        formId='tier'
        initialValues={values}
        previewValues={values}
        sectionState={sections}
        onSectionStateChange={(id, open) => setSections((current) => ({ ...current, [id]: open }))}
        onPreviewChange={() => {}}
        requireStripeMonthlyPriceId
        isPending={false}
        onSubmit={submit}
      />
    )
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  onTestFinished(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })
  await act(async () => root.render(<Editor />))
  const form = container.querySelector('form')!
  expect(form.querySelector('#tier-section-general button')).toHaveTextContent(
    'Choose icon for feature 1'
  )
  const visible: string[] = []
  form.addEventListener(
    'invalid',
    (event) => {
      const field = event.target as HTMLInputElement
      if (!field.closest('[hidden]')) visible.push(field.closest('section')!.id)
    },
    true
  )
  act(() => form.requestSubmit())
  expect(visible).toEqual(['tier-section-general', 'tier-section-pricing'])
  expect(submit).not.toHaveBeenCalled()
})
