import { Icon } from 'lucide-react'

const sprite = new URL('lucide-static/sprite.svg', import.meta.url).pathname

export function BillingFeatureIcon({ name, className }: { name: string; className: string }) {
  return (
    <span aria-hidden='true' className={className}>
      <Icon iconNode={[]} className='size-full'>
        <use href={`${sprite}#${encodeURIComponent(name)}`} />
      </Icon>
    </span>
  )
}
