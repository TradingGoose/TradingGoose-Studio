'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useSession } from '@/lib/auth-client'
import { createLogger } from '@/lib/logs/console/logger'
import type { AppSession } from '@/lib/session/session-context'
import { Link } from '@/i18n/navigation'
import { useProfilePictureUpload } from '../hooks/use-profile-picture-upload'
import { DEFAULT_AVATAR_SRC, ProfileImageUpload } from '../shared/profile-image-upload'
import { ProfileNameField } from '../shared/profile-name-field'
import { ProfileDetailsForm } from './profile-details-form'

const logger = createLogger('ProfileSettings')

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

  const updateUserImage = async (imageUrl: string | null, authorization?: string) => {
    try {
      const response = await fetch('/api/users/me/profile', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(authorization && { 'x-profile-upload': authorization }),
        },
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

  const upload = useProfilePictureUpload({
      messages: {
        fileTooLarge: (fileName) => t('status.profilePictureFileTooLarge', { name: fileName }),
        unsupportedFormat: (fileName) =>
          t('status.profilePictureUnsupportedFormat', { name: fileName }),
        uploadFailed: t('status.unableToUpdateProfilePicture'),
      },
      currentImage: userImage,
      onUpload: async (url, authorization) => {
        await upload.persist(() => updateUserImage(url, authorization))
        setProfilePictureError(null)
      },
      onError: setProfilePictureError,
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

  const image = upload.previewUrl || userImage || DEFAULT_AVATAR_SRC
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
        <ProfileImageUpload
          label={t('profilePicture')}
          uploadingLabel={t('uploadingImage')}
          src={avatarSrc}
          alt={displayName || t('profilePictureAlt')}
          upload={upload}
          error={profilePictureError}
        />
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
