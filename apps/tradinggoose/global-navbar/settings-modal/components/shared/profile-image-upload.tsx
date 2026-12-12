import { type DragEvent, useState } from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import Image from 'next/image'
import { useTranslations } from 'next-intl'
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
  disabled = false,
  error,
}: {
  label: string
  uploadingLabel: string
  src: string | null
  alt: string
  upload: ReturnType<typeof useProfilePictureUpload>
  disabled?: boolean
  error?: string | null
}) {
  const copy = useTranslations('workspace.settingsModal.account')
  const [isDragActive, setIsDragActive] = useState(false)
  const busy = disabled || upload.isUploading
  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setIsDragActive(false)
    if (!busy && event.dataTransfer.files?.length) {
      void upload.handleFile(event.dataTransfer.files[0])
    }
  }

  return (
    <Card className='border-none shadow-none'>
      <CardHeader className='pb-4'>
        <CardTitle className='font-semibold text-base'>{label}</CardTitle>
      </CardHeader>
      <CardContent className='space-y-4'>
        <Input
          type='file'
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
          className={`group relative flex w-full flex-col items-center justify-center gap-4 rounded-md border-2 border-dashed px-4 py-6 text-center transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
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
          <span className='relative flex h-24 w-24 items-center justify-center overflow-hidden rounded-md border bg-muted shadow-sm'>
            <Image
              src={src || DEFAULT_AVATAR_SRC}
              alt={alt}
              width={96}
              height={96}
              unoptimized
              className='h-full w-full object-cover'
            />
            {upload.isUploading && (
              <span className='absolute inset-0 flex items-center justify-center rounded-md bg-black/40 text-white'>
                <Loader2 className='h-5 w-5 animate-spin' aria-hidden='true' />
              </span>
            )}
          </span>
          <span className='space-y-1'>
            <span role='status' className='block font-medium text-sm'>
              {upload.isUploading ? uploadingLabel : copy('dropImage')}
            </span>
            <span className='block text-muted-foreground text-xs'>{copy('imageHint')}</span>
          </span>
        </button>
        {error && (
          <div
            role='alert'
            className='flex items-start gap-2 rounded-sm border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive text-xs'
          >
            <AlertCircle className='mt-0.5 h-4 w-4 flex-none' />
            <span>{error}</span>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
