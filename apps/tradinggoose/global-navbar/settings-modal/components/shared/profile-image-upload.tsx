import { type DragEvent, useState } from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import type { useProfilePictureUpload } from '../hooks/use-profile-picture-upload'

export const DEFAULT_AVATAR_SRC = '/profile/avatar.png'

export function ProfileImageUpload({
  label,
  uploadingLabel,
  src,
  alt,
  upload,
  canRemove,
  error,
}: {
  label: string
  uploadingLabel: string
  src: string | null
  alt: string
  upload: ReturnType<typeof useProfilePictureUpload>
  canRemove: boolean
  error?: string | null
}) {
  const copy = useTranslations('workspace.settingsModal.profile')
  const [isDragActive, setIsDragActive] = useState(false)
  const busy = upload.isUploading
  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setIsDragActive(false)
    if (!busy && event.dataTransfer.files?.length) {
      void upload.handleFile(event.dataTransfer.files[0])
    }
  }

  return (
    <Card className='min-w-0 grow basis-56 border-none shadow-none'>
      <CardHeader className='pb-4'>
        <CardTitle className='font-semibold text-base'>{label}</CardTitle>
      </CardHeader>
      <CardContent className='space-y-4'>
        <Input
          type='file'
          aria-label={label}
          accept='image/png,image/jpeg,image/jpg'
          className='hidden'
          ref={upload.fileInputRef}
          onChange={(event) => void upload.handleFile(event.target.files?.[0])}
          disabled={busy}
        />
        <button
          type='button'
          aria-label={label}
          aria-busy={upload.isUploading}
          disabled={busy}
          className={`group relative flex w-full flex-col items-center justify-center gap-4 rounded-md border-2 border-dashed p-4 py-6 text-center transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            isDragActive
              ? 'border-primary bg-primary/10'
              : 'border-muted-foreground/35 bg-card hover:border-primary/40 hover:bg-muted/70'
          }`}
          onClick={() => upload.fileInputRef.current?.click()}
          onDragOver={(event) => {
            event.preventDefault()
            event.stopPropagation()
            if (!busy) setIsDragActive(true)
          }}
          onDragLeave={(event) => {
            event.preventDefault()
            event.stopPropagation()
            const nextTarget = event.relatedTarget as Node | null
            if (!nextTarget || !event.currentTarget.contains(nextTarget)) setIsDragActive(false)
          }}
          onDrop={handleDrop}
        >
          <Avatar className='size-24 rounded-md border bg-muted shadow-sm'>
            <AvatarImage src={src || DEFAULT_AVATAR_SRC} alt={alt} className='object-cover' />
            <AvatarFallback>{alt.charAt(0)}</AvatarFallback>
            {upload.isUploading && (
              <span className='absolute inset-0 flex items-center justify-center rounded-md bg-black/40 text-white'>
                <Loader2 className='h-5 w-5 animate-spin' aria-hidden='true' />
              </span>
            )}
          </Avatar>
          <span className='space-y-1'>
            <span role='status' className='block font-medium text-sm'>
              {upload.isUploading ? uploadingLabel : copy('dropImage')}
            </span>
            <span className='block text-muted-foreground text-xs'>{copy('imageHint')}</span>
          </span>
        </button>
        {canRemove && (
          <Button
            type='button'
            variant='outline'
            size='sm'
            disabled={busy}
            onClick={() => void upload.handleFile(null)}
          >
            {copy('removePicture')}
          </Button>
        )}
        {error && (
          <div
            role='alert'
            className='flex items-start gap-2 rounded-sm border border-destructive/30 bg-destructive/10 p-2 text-destructive text-xs'
          >
            <AlertCircle className='mt-0.5 h-4 w-4 flex-none' />
            <span>{error}</span>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
