import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'
import { Button, Input } from '@/components/ui'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '@/components/ui/dialog'
import { organizationMutationOptions } from '@/hooks/queries/organization'
import { useProfilePictureUpload } from '../hooks/use-profile-picture-upload'

export function TeamProfile({
  organization,
  suggestedName,
  onClose,
  onCreated,
}: {
  organization?: { id: string; name: string; logo?: string | null }
  suggestedName: string
  onClose: () => void
  onCreated?: (id: string) => void
}) {
  const copy = useTranslations('workspace.settingsModal.team.profile')
  const account = useTranslations('workspace.settingsModal.account')
  const [name, setName] = useState(organization?.name ?? suggestedName)
  const [logo, setLogo] = useState(organization?.logo ?? '')
  const [error, setError] = useState<string | null>(null)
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
  const pending = create.isPending || update.isPending || upload.isUploading
  async function save() {
    setError(null)
    try {
      if (organization)
        await update.mutateAsync({ organizationId: organization.id, name: name.trim(), logo })
      else onCreated?.((await create.mutateAsync({ name: name.trim(), logo })).organizationId)
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : copy('error'))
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
          value={name}
          onChange={(event) => setName(event.target.value)}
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
          <Button onClick={() => void save()} disabled={pending || !name.trim()}>
            {copy(organization ? 'save' : 'create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
