import { type FormEvent, useRef, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { profileSchema, type UserProfile } from '@/lib/auth/profile'
import { client } from '@/lib/auth-client'

export function ProfileDetailsForm({
  initial,
  onSaved,
}: {
  initial: UserProfile
  onSaved?: () => void
}) {
  const t = useTranslations('workspace.settingsModal.profile')
  const [about, setAbout] = useState(initial.about ?? '')
  const [rows, setRows] = useState(() => initial.profileLinks.map((url, id) => ({ id, url })))
  const nextId = useRef(rows.length)
  const focusId = useRef<number | null>(null)
  const [invalidRow, setInvalidRow] = useState<number | null>(null)
  const [status, setStatus] = useState<'saving' | 'saved' | 'error' | null>(null)

  function addLink() {
    const id = nextId.current++
    focusId.current = id
    setRows([...rows, { id, url: '' }])
    setStatus(null)
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const links = rows.filter(({ url }) => url.trim())
    const result = profileSchema.safeParse({ about, profileLinks: links.map(({ url }) => url) })
    if (!result.success) {
      const index = result.error.issues[0].path[1]
      if (typeof index === 'number') {
        const { id } = links[index]
        setInvalidRow(id)
        event.currentTarget.querySelector<HTMLInputElement>(`#profile-link-${id}`)?.focus()
      }
      return
    }
    setStatus('saving')
    try {
      const profile = result.data
      const { error } = await client.updateUser({ profile })
      if (error) throw error
      setAbout(profile.about ?? '')
      setRows(links.map(({ id }, index) => ({ id, url: profile.profileLinks[index] })))
      setStatus('saved')
      onSaved?.()
    } catch {
      setStatus('error')
    }
  }

  return (
    <form onSubmit={save} aria-busy={status === 'saving'} onChange={() => setStatus(null)}>
      <fieldset disabled={status === 'saving'} className='min-w-0 space-y-4'>
        <div className='space-y-1'>
          <Label htmlFor='profile-about'>{t('about')}</Label>
          <Textarea
            id='profile-about'
            value={about}
            onChange={(event) => setAbout(event.target.value)}
          />
        </div>
        <fieldset className='min-w-0 space-y-2'>
          <legend className='mb-1 font-medium text-sm'>{t('links')}</legend>
          {rows.map(({ id, url }, index) => (
            <div key={id} className='flex items-center gap-2'>
              <Input
                id={`profile-link-${id}`}
                ref={(input) => {
                  if (input && focusId.current === id) {
                    input.focus()
                    focusId.current = null
                  }
                }}
                inputMode='url'
                autoCapitalize='none'
                spellCheck={false}
                aria-label={t('link', { number: index + 1 })}
                aria-invalid={invalidRow === id}
                aria-describedby={invalidRow === id ? 'profile-link-error' : undefined}
                value={url}
                onChange={(event) => {
                  setInvalidRow(null)
                  setRows(
                    rows.map((row) => (row.id === id ? { id, url: event.target.value } : row))
                  )
                }}
              />
              <Button
                type='button'
                size='icon'
                variant='ghost'
                aria-label={t('removeLink', { number: index + 1 })}
                onClick={() => {
                  setRows(rows.filter((row) => row.id !== id))
                  setInvalidRow(null)
                  setStatus(null)
                }}
              >
                <Trash2 />
              </Button>
            </div>
          ))}
          {invalidRow !== null && (
            <p id='profile-link-error' role='alert' className='text-destructive text-sm'>
              {t('invalidLink')}
            </p>
          )}
          <Button type='button' variant='outline' size='sm' onClick={addLink}>
            <Plus />
            {t('addLink')}
          </Button>
        </fieldset>
        <Button type='submit'>{t(status === 'saving' ? 'saving' : 'save')}</Button>
        {status === 'saved' && (
          <p role='status' className='text-sm'>
            {t('status.profileSaved')}
          </p>
        )}
        {status === 'error' && (
          <p role='alert' className='text-destructive text-sm'>
            {t('status.saveError')}
          </p>
        )}
      </fieldset>
    </form>
  )
}
