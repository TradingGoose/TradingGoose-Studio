'use client'

import { useState } from 'react'
import { Combobox } from '@base-ui/react/combobox'
import type { BillingTierFeature } from '@tradinggoose/db/schema'
import { ChevronDown, Plus, X } from 'lucide-react'
import { iconNames } from 'lucide-react/dynamic'
import { BillingFeatureIcon } from '@/components/billing-feature-icon'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { AdminBillingCopy } from './tier-editor'

export type PricingFeatureRow = BillingTierFeature & { key: number }

const ICON_PAGE_SIZE = 32
const featureIcons = [...iconNames].sort()

export function PricingFeaturesField({
  copy,
  rows,
  onChange,
}: {
  copy: AdminBillingCopy['editor']['general']
  rows: PricingFeatureRow[]
  onChange: (rows: PricingFeatureRow[]) => void
}) {
  const [limit, setLimit] = useState(ICON_PAGE_SIZE)

  function updateRow(key: number, changes: Partial<BillingTierFeature>) {
    onChange(rows.map((row) => (row.key === key ? { ...row, ...changes } : row)))
  }

  return (
    <fieldset className='min-w-0 space-y-2'>
      <legend className='mb-2 font-medium text-sm'>{copy.pricingFeatures}</legend>
      {rows.map((row, index) => (
        <div key={row.key} className='flex items-center gap-2'>
          <Combobox.Root<string>
            items={featureIcons}
            value={row.icon || null}
            onValueChange={(icon) => updateRow(row.key, { icon: icon ?? '' })}
            limit={limit}
            onInputValueChange={() => setLimit(ICON_PAGE_SIZE)}
            autoHighlight
            required
          >
            <Combobox.Trigger
              render={<Button type='button' variant='outline' className='h-9 gap-1 px-2' />}
              aria-label={[`${copy.featureIcon} ${index + 1}`, row.icon].filter(Boolean).join(', ')}
              title={row.icon || copy.featureIcon}
            >
              <BillingFeatureIcon name={row.icon || 'shapes'} className='size-4' />
              <ChevronDown className='size-3' aria-hidden='true' />
            </Combobox.Trigger>
            <Combobox.Portal>
              <Combobox.Positioner align='start' sideOffset={4} className='z-50'>
                <Combobox.Popup className='w-64 max-w-[var(--available-width)] rounded-md border bg-popover p-1 text-popover-foreground shadow-md'>
                  <Combobox.Input
                    render={<Input className='h-8' />}
                    aria-label={copy.searchIcons}
                    placeholder={copy.searchIcons}
                  />
                  <Combobox.Empty className='text-muted-foreground text-sm'>
                    {copy.noIconsFound}
                  </Combobox.Empty>
                  <Combobox.List
                    className='max-h-56 overflow-y-auto'
                    onScroll={({ currentTarget: list }) => {
                      if (list.scrollTop + list.clientHeight >= list.scrollHeight - 32) {
                        setLimit((current) =>
                          Math.min(current + ICON_PAGE_SIZE, featureIcons.length)
                        )
                      }
                    }}
                  >
                    {(name: string) => (
                      <Combobox.Item
                        key={name}
                        value={name}
                        className='flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm data-[highlighted]:bg-accent data-[selected]:font-semibold'
                      >
                        <BillingFeatureIcon name={name} className='size-4 shrink-0' />
                        {name}
                      </Combobox.Item>
                    )}
                  </Combobox.List>
                </Combobox.Popup>
              </Combobox.Positioner>
            </Combobox.Portal>
          </Combobox.Root>
          <Input
            className='h-9 min-w-0 flex-1'
            aria-label={`${copy.featureText} ${index + 1}`}
            placeholder={copy.featureText}
            value={row.text}
            onChange={(event) => updateRow(row.key, { text: event.target.value })}
            required
          />
          <Button
            type='button'
            variant='ghost'
            size='icon'
            aria-label={`${copy.removeFeature} ${index + 1}`}
            onClick={() => onChange(rows.filter(({ key }) => key !== row.key))}
          >
            <X className='size-4' aria-hidden='true' />
          </Button>
        </div>
      ))}
      <Button
        type='button'
        size='sm'
        variant='outline'
        onClick={() =>
          onChange([...rows, { key: (rows.at(-1)?.key ?? -1) + 1, icon: '', text: '' }])
        }
      >
        <Plus className='size-4' aria-hidden='true' />
        {copy.newFeature}
      </Button>
    </fieldset>
  )
}
