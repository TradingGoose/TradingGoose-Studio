'use client'

import { type ChangeEvent, type DragEvent, useEffect, useState } from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { useSession } from '@/lib/auth-client'
import { createLogger } from '@/lib/logs/console/logger'
import type { AppSession } from '@/lib/session/session-context'
import { Link } from '@/i18n/navigation'
import { useProfilePictureUpload } from '../hooks/use-profile-picture-upload'
import { ProfileNameField } from '../shared/profile-name-field'
import { ProfileDetailsForm } from './profile-details-form'

const logger = createLogger('ProfileSettings')
const DEFAULT_AVATAR_SRC = '/profile/avatar.png'

export function ProfileSettings() {
  const { data: session } = useSession()
  return session?.user ? <ProfileEditor key={session.user.id} user={session.user} /> : null
}

function ProfileEditor({ user }: { user: NonNullable<NonNullable<AppSession>['user']> }) {
  const t = useTranslations('workspace.settingsModal.profile')
  const userId = user.id
  const [displayName, setDisplayName] = useState(user.name ?? '')
  const [userImage, setUserImage] = useState(user.image ?? null)
  const [avatarVersion, setAvatarVersion] = useState(
    user.updatedAt ? new Date(user.updatedAt).getTime() : 0
  )
  const [details, setDetails] = useState<{ about: string | null; profileLinks: string[] }>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [profilePictureError, setProfilePictureError] = useState<string | null>(null)
  const [isDragActive, setIsDragActive] = useState(false)

  const updateUserImage = async (imageUrl: string | null) => {
    try {
      const response = await fetch('/api/users/me/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: imageUrl }),
      })

      if (!response.ok) {
        throw new Error(
          imageUrl ? t('status.profilePictureUpdateError') : t('status.profilePictureRemoveError')
        )
      }

      setUserImage(imageUrl)
      const version = Date.now()
      setAvatarVersion(version)
      if (typeof window !== 'undefined') {
        if (userId) {
          window.localStorage.setItem(`user-avatar-version-${userId}`, String(version))
          window.localStorage.setItem(`user-avatar-url-${userId}`, imageUrl ?? '')
        }
        window.dispatchEvent(
          new CustomEvent('user-avatar-updated', { detail: { url: imageUrl, version } })
        )
      }
    } catch (error) {
      logger.error('Failed to update profile picture', error)
      const errorMessage =
        error instanceof Error ? error.message : t('status.unableToUpdateProfilePicture')
      setProfilePictureError(errorMessage)
      throw new Error(errorMessage)
    }
  }

  const { previewUrl, fileInputRef, handleThumbnailClick, handleFileChange, isUploading } =
    useProfilePictureUpload({
      messages: {
        fileTooLarge: (fileName) => t('status.profilePictureFileTooLarge', { name: fileName }),
        unsupportedFormat: (fileName) =>
          t('status.profilePictureUnsupportedFormat', { name: fileName }),
        uploadFailed: t('status.unableToUpdateProfilePicture'),
      },
      currentImage: userImage,
      onUpload: async (url) => {
        await updateUserImage(url)
        setProfilePictureError(null)
      },
      onError: (error) => {
        setProfilePictureError(error)
      },
    })

  useEffect(() => {
    let active = true
    async function loadProfile() {
      try {
        const response = await fetch('/api/users/me/profile')
        if (!response.ok) throw new Error('Failed to fetch profile')
        const { user: profile } = await response.json()
        if (!active) return
        setDisplayName(profile.name)
        setUserImage(profile.image)
        const version = new Date(profile.updatedAt).getTime()
        setAvatarVersion(version)
        setDetails({ about: profile.about, profileLinks: profile.profileLinks })
        window.localStorage.setItem(`user-avatar-version-${userId}`, String(version))
        window.localStorage.setItem(`user-avatar-url-${userId}`, profile.image ?? '')
        window.localStorage.setItem(`user-name-${userId}`, profile.name)
      } catch (error) {
        if (active) {
          logger.error('Error fetching profile', error)
          setLoadFailed(true)
        }
      }
    }
    void loadProfile()
    return () => {
      active = false
    }
  }, [userId])

  const saveDisplayName = async (nextDisplayName: string) => {
    if (!nextDisplayName) return t('status.nameRequiredValidation')
    try {
      const response = await fetch('/api/users/me/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: nextDisplayName }),
      })

      if (!response.ok) return t('status.failedUpdateName')

      setDisplayName(nextDisplayName)
      if (typeof window !== 'undefined') {
        if (userId) {
          window.localStorage.setItem(`user-name-${userId}`, nextDisplayName)
        }
        window.dispatchEvent(
          new CustomEvent('user-name-updated', { detail: { name: nextDisplayName } })
        )
      }
    } catch (error) {
      logger.error('Error updating display name:', error)
      return t('status.unableToUpdateName')
    }
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setIsDragActive(true)
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const nextTarget = event.relatedTarget as Node | null
    if (!nextTarget || !event.currentTarget.contains(nextTarget)) {
      setIsDragActive(false)
    }
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setIsDragActive(false)

    if (!isUploading && event.dataTransfer.files?.length) {
      const syntheticEvent = {
        target: { files: event.dataTransfer.files },
      } as unknown as ChangeEvent<HTMLInputElement>
      void handleFileChange(syntheticEvent)
    }
  }

  const image = previewUrl || userImage || DEFAULT_AVATAR_SRC
  const avatarSrc =
    avatarVersion && image.startsWith('/api/')
      ? `${image}${image.includes('?') ? '&' : '?'}v=${avatarVersion}`
      : image

  return (
    <fieldset
      disabled={!details && !loadFailed}
      className='min-w-0 bg-background p-6 [container-type:inline-size]'
    >
      <div className='grid gap-6 [@container(min-width:40rem)]:grid-cols-[240px_minmax(0,1fr)]'>
        <Card className='border-none shadow-none'>
          <CardHeader className='pb-4'>
            <CardTitle className='font-semibold text-base'>{t('profilePicture')}</CardTitle>
          </CardHeader>
          <CardContent className='space-y-4'>
            <Input
              type='file'
              accept='image/png,image/jpeg,image/jpg'
              aria-label={t('profilePicture')}
              className='hidden'
              ref={fileInputRef}
              onChange={handleFileChange}
              disabled={isUploading}
            />
            <div onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
              <Button
                type='button'
                variant='outline'
                className={`h-auto w-full flex-col gap-2 whitespace-normal border-2 border-dashed px-4 py-6 ${isDragActive ? 'border-primary bg-primary/10' : ''}`}
                onClick={handleThumbnailClick}
                disabled={isUploading}
                aria-busy={isUploading}
              >
                <Avatar className='size-24 rounded-md border bg-muted'>
                  <AvatarImage
                    src={avatarSrc}
                    alt={displayName || t('profilePictureAlt')}
                    className='object-cover'
                  />
                  <AvatarFallback>{displayName.charAt(0)}</AvatarFallback>
                </Avatar>
                {isUploading && <Loader2 className='size-5 animate-spin' />}
                <span>{t('dropImage')}</span>
                <span className='text-muted-foreground text-xs'>{t('imageHint')}</span>
              </Button>
            </div>
            {profilePictureError && (
              <p role='alert' className='flex items-center gap-2 text-destructive text-xs'>
                <AlertCircle className='size-4' />
                {profilePictureError}
              </p>
            )}
          </CardContent>
        </Card>
        <div className='min-w-0 space-y-5'>
          <p className='text-muted-foreground text-sm'>
            {t('publicNote')}{' '}
            {user.username && (
              <Link className='underline' href={`/users/${user.username}`} target='_blank'>
                {t('viewProfile')}
              </Link>
            )}
          </p>
          <ProfileNameField id='displayName' value={displayName} onSave={saveDisplayName} />
          {details && <ProfileDetailsForm initial={details} />}
          {loadFailed && (
            <p role='alert' className='text-destructive text-sm'>
              {t('loadError')}
            </p>
          )}
        </div>
      </div>
    </fieldset>
  )
}
