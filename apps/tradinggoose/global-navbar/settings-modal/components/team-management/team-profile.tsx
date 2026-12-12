import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'
import { Button, DialogFooter, Input, Label } from '@/components/ui'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { client } from '@/lib/auth-client'
import { validateSlug } from '@/lib/organization/utils'
import { organizationMutationOptions } from '@/hooks/queries/organization'
import { useProfilePictureUpload } from '../hooks/use-profile-picture-upload'
import { ProfileImageUpload } from '../shared/profile-image-upload'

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
  const nameInput = useRef<HTMLInputElement>(null)
  useEffect(() => nameInput.current?.focus(), [])
  const queryClient = useQueryClient()
  const create = useMutation(organizationMutationOptions.createOrganization(queryClient))
  const update = useMutation(organizationMutationOptions.updateProfile(queryClient))
  const upload = useProfilePictureUpload({
    currentImage: logo,
    onUpload: (url) => {
      setLogo(url)
      setError(null)
    },
    onError: setError,
    messages: {
      fileTooLarge: (name) => account('status.profilePictureFileTooLarge', { name }),
      unsupportedFormat: (name) => account('status.profilePictureUnsupportedFormat', { name }),
      uploadFailed: copy('uploadFailed'),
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
      await upload.persist(async (authorization) => {
        const profile = { name: trimmedName, slug: trimmedSlug, logo, authorization }
        if (organization) await update.mutateAsync({ organizationId: organization.id, ...profile })
        else onCreated?.((await create.mutateAsync(profile)).organizationId)
      })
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
    <form
      className='bg-background py-6 [container-type:inline-size] sm:px-6'
      aria-busy={isSaving}
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          if (!isSaving) onClose()
        }
      }}
    >
      <div className='grid grid-cols-1 gap-6 p-6 [@container(min-width:40rem)]:grid-cols-[280px_minmax(0,1fr)]'>
        <ProfileImageUpload
          label={copy('logo')}
          uploadingLabel={copy('uploading')}
          src={upload.previewUrl}
          alt={name || copy('logo')}
          upload={upload}
          disabled={isSaving}
        />
        <Card className='border-none shadow-none'>
          <CardHeader className='space-y-1 pb-5'>
            <CardTitle className='font-semibold text-lg'>
              {copy(organization ? 'edit' : 'create')}
            </CardTitle>
            <p className='text-muted-foreground text-sm'>{copy('description')}</p>
          </CardHeader>
          <CardContent className='space-y-5'>
            <div className='grid grid-cols-1 items-end gap-4 sm:grid-cols-2'>
              <div className='space-y-1'>
                <Label htmlFor='team-profile-name'>{copy('name')}</Label>
                <Input
                  ref={nameInput}
                  id='team-profile-name'
                  required
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  disabled={isSaving}
                />
              </div>
              <div className='space-y-1'>
                <Label htmlFor='team-profile-slug'>{copy('slug')}</Label>
                <Input
                  id='team-profile-slug'
                  required
                  value={slug}
                  onChange={(event) => setSlug(event.target.value)}
                  disabled={isSaving}
                />
              </div>
            </div>
            {error && (
              <p role='alert' className='text-destructive text-sm'>
                {error}
              </p>
            )}
            <DialogFooter className='gap-2 sm:space-x-0'>
              <Button type='button' variant='outline' onClick={onClose} disabled={isSaving}>
                {copy('cancel')}
              </Button>
              <Button type='submit' disabled={pending || !name.trim() || !slug.trim()}>
                {copy(isSaving ? 'saving' : organization ? 'save' : 'create')}
              </Button>
            </DialogFooter>
          </CardContent>
        </Card>
      </div>
    </form>
  )
}
