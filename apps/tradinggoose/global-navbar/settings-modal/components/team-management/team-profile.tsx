import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'
import { Button, Input } from '@/components/ui'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '@/components/ui/dialog'
import { client } from '@/lib/auth-client'
import { validateSlug } from '@/lib/organization/utils'
import { organizationMutationOptions } from '@/hooks/queries/organization'
import { useProfilePictureUpload } from '../hooks/use-profile-picture-upload'

export function TeamProfile({
  organization,
  suggestedName,
  onClose,
  onCreated,
}: {
  organization?: { id: string; name: string; slug: string; logo?: string | null }
  suggestedName: string
  onClose: () => void
  onCreated?: (id: string) => void
}) {
  const copy = useTranslations('workspace.settingsModal.team.profile')
  const account = useTranslations('workspace.settingsModal.account')
  const [name, setName] = useState(organization?.name ?? suggestedName)
  const [slug, setSlug] = useState(organization?.slug ?? '')
  const [logo, setLogo] = useState(organization?.logo ?? '')
  const [error, setError] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const queryClient = useQueryClient()
  const create = useMutation(organizationMutationOptions.createOrganization(queryClient))
  const update = useMutation(organizationMutationOptions.updateProfile(queryClient))
  const upload = useProfilePictureUpload({
    currentImage: logo,
    onUpload: (url) => {
      setLogo(url ?? '')
      setError(null)
    },
    onError: setError,
    messages: {
      fileTooLarge: (name) => account('status.profilePictureFileTooLarge', { name }),
      unsupportedFormat: (name) => account('status.profilePictureUnsupportedFormat', { name }),
      uploadFailed: account('status.unableToUpdateProfilePicture'),
    },
  })
  const pending = isSaving || upload.isUploading
  async function save() {
    const trimmedName = name.trim()
    const trimmedSlug = slug.trim()
    if (pending || !trimmedName || !trimmedSlug) return
    setError(null)
    if (!validateSlug(trimmedSlug)) {
      setError(copy('invalidSlug'))
      return
    }
    setIsSaving(true)
    try {
      if (!organization || trimmedSlug !== organization.slug) {
        const result = await client.organization.checkSlug({ slug: trimmedSlug })
        if (result.error)
          throw Object.assign(new Error(result.error.message || copy('checkError')), {
            code: result.error.code,
          })
        if (result.data?.status !== true) throw new Error(copy('checkError'))
      }
      const profile = { name: trimmedName, slug: trimmedSlug, logo }
      if (organization) await update.mutateAsync({ organizationId: organization.id, ...profile })
      else onCreated?.((await create.mutateAsync(profile)).organizationId)
      onClose()
    } catch (cause) {
      const taken =
        cause instanceof Error &&
        'code' in cause &&
        (cause.code === 'ORGANIZATION_SLUG_ALREADY_TAKEN' ||
          cause.code === 'ORGANIZATION_ALREADY_EXISTS')
      setError(taken ? copy('slugTaken') : cause instanceof Error ? cause.message : copy('error'))
    } finally {
      setIsSaving(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose()
      }}
    >
      <DialogContent className='max-w-md'>
        <DialogTitle>{copy(organization ? 'edit' : 'create')}</DialogTitle>
        <input
          ref={upload.fileInputRef}
          type='file'
          accept='image/png,image/jpeg'
          className='hidden'
          onChange={upload.handleFileChange}
        />
        <Button
          variant='ghost'
          onClick={upload.handleThumbnailClick}
          disabled={pending}
          aria-label={copy('avatar')}
          className='h-16 w-16 p-0'
        >
          <Avatar className='h-16 w-16'>
            <AvatarImage src={upload.previewUrl || undefined} alt={name} />
            <AvatarFallback>{name.slice(0, 1)}</AvatarFallback>
          </Avatar>
        </Button>
        <label htmlFor='team-profile-name'>{copy('name')}</label>
        <Input
          id='team-profile-name'
          required
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={pending}
        />
        <label htmlFor='team-profile-slug'>{copy('slug')}</label>
        <Input
          id='team-profile-slug'
          required
          value={slug}
          onChange={(event) => setSlug(event.target.value)}
          disabled={pending}
        />
        {error && (
          <p role='alert' className='text-destructive text-sm'>
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant='outline' onClick={onClose} disabled={pending}>
            {copy('cancel')}
          </Button>
          <Button onClick={() => void save()} disabled={pending || !name.trim() || !slug.trim()}>
            {copy(isSaving ? 'saving' : organization ? 'save' : 'create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
