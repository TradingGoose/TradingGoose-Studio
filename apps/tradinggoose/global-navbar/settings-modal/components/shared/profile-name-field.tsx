'use client'

import { useEffect, useRef, useState } from 'react'
import { Check, Pencil, X } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

const editButtonClass =
  'inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50'

export function ProfileNameField({
  id,
  value,
  onSave,
}: {
  id: 'displayName' | 'username'
  value: string
  onSave: (value: string) => Promise<string | undefined>
}) {
  const t = useTranslations('workspace.settingsModal')
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const username = id === 'username'
  const editing = draft !== null

  useEffect(() => {
    if (editing) {
      input.current?.focus()
      input.current?.select()
    }
  }, [editing])

  useEffect(() => {
    if (error) input.current?.focus()
  }, [error])

  const cancel = () => {
    setDraft(null)
    setError('')
  }

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (draft === null || busy) return
    const next = draft.trim()
    if (next && (username ? next.toLowerCase() === value.toLowerCase() : next === value)) {
      cancel()
      return
    }
    setBusy(true)
    setError('')
    const message = await onSave(next)
    setBusy(false)
    if (message) setError(message)
    else cancel()
  }

  return (
    <div className='space-y-1'>
      <Label htmlFor={id}>{t(username ? 'account.username.label' : 'profile.displayName')}</Label>
      {editing ? (
        <form
          onSubmit={save}
          aria-busy={busy}
          onBlur={(event) => {
            if (!busy && !event.currentTarget.contains(event.relatedTarget)) cancel()
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !busy) {
              event.preventDefault()
              event.stopPropagation()
              cancel()
            }
          }}
        >
          <div className='flex max-w-md flex-wrap items-center gap-2'>
            <Input
              id={id}
              ref={input}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              disabled={busy}
              required={username}
              autoComplete={username ? 'username' : 'off'}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? `${id}-error` : undefined}
              className='h-7 min-w-0 grow basis-24'
            />
            <div className='flex gap-1'>
              <button
                type='submit'
                className={editButtonClass}
                onMouseDown={(event) => event.preventDefault()}
                disabled={busy}
              >
                <Check className='h-3.5 w-3.5' />
                <span className='sr-only'>
                  {t(username ? 'account.username.save' : 'profile.saveName')}
                </span>
              </button>
              <button type='button' className={editButtonClass} onClick={cancel} disabled={busy}>
                <X className='h-3.5 w-3.5' />
                <span className='sr-only'>
                  {t(username ? 'account.username.cancel' : 'profile.cancelEditingName')}
                </span>
              </button>
            </div>
          </div>
          {error && (
            <p role='alert' id={`${id}-error`} className='text-destructive text-xs'>
              {error}
            </p>
          )}
        </form>
      ) : (
        <div className='flex items-center gap-2'>
          <p className='truncate font-medium' title={value}>
            {value || '—'}
          </p>
          <button type='button' className={editButtonClass} onClick={() => setDraft(value)}>
            <Pencil className='h-3.5 w-3.5' />
            <span className='sr-only'>
              {t(username ? 'account.username.edit' : 'profile.editName')}
            </span>
          </button>
        </div>
      )}
    </div>
  )
}
