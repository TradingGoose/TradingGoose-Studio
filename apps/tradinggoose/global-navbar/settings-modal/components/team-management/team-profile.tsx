import { useLayoutEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'
import { Button, Input, Label } from '@/components/ui'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { client, useSession } from '@/lib/auth-client'
import { type Organization, validateSlug } from '@/lib/organization'
import { organizationMutationOptions, ProfileSaveRejected } from '@/hooks/queries/organization'
import { releaseProfileUpload, useProfilePictureUpload } from '../hooks/use-profile-picture-upload'
import { ProfileImageUpload } from '../shared/profile-image-upload'

export function TeamProfile({
  organization,
  onSaved,
  onCancel,
  disabled,
}: {
  organization?: Organization
  onSaved: (id: string) => void
  onCancel?: () => void
  disabled: boolean
}) {
  const copy = useTranslations('workspace.settingsModal.team')
  const account = useTranslations('workspace.settingsModal.account')
  const { data: session } = useSession()
  const [original] = useState(organization)
  const [name, setName] = useState(
    () =>
      original?.name ??
      (session?.user?.name ? copy('defaultTeamName', { name: session.user.name }) : '')
  )
  const [slug, setSlug] = useState(original?.slug ?? '')
  const [error, setError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const revision = useRef(0)
  const [image, setImage] = useState<{ url: string; authorization: string }>()
  const unused = useRef<string>(undefined)
  const nameInput = useRef<HTMLInputElement>(null)
  const save = useMutation(organizationMutationOptions.saveProfile(useQueryClient()))

  useLayoutEffect(() => {
    nameInput.current?.focus()
    return () => {
      revision.current++
      if (unused.current) void releaseProfileUpload(unused.current)
    }
  }, [])
  useLayoutEffect(() => {
    if (disabled && checking) edit()
  }, [disabled, checking])

  function edit() {
    revision.current++
    setChecking(false)
    setError(null)
  }

  const upload = useProfilePictureUpload({
    currentImage: image?.url ?? original?.logo,
    messages: {
      fileTooLarge: (name) => account('status.profilePictureFileTooLarge', { name }),
      unsupportedFormat: (name) => account('status.profilePictureUnsupportedFormat', { name }),
      uploadFailed: copy('errors.uploadFailed'),
    },
    onError: setError,
    onUpload: (url, authorization) => {
      if (unused.current) void releaseProfileUpload(unused.current)
      unused.current = authorization
      setImage({ url, authorization })
      edit()
    },
  })

  const busy = checking || save.isPending
  const draft = { name: name.trim(), slug: slug.trim() }
  const unchanged =
    original && draft.name === original.name && draft.slug === original.slug && !image

  async function submit() {
    if (disabled || busy || upload.isUploading || unchanged || !session?.user) return
    if (!draft.name) return setError(copy('errors.nameRequired'))
    if (!validateSlug(draft.slug)) return setError(copy('errors.invalidSlug'))
    const current = ++revision.current
    setError(null)
    if (draft.slug !== original?.slug) {
      setChecking(true)
      const result = await client.organization.checkSlug({ slug: draft.slug }).catch(() => null)
      if (current !== revision.current) return
      setChecking(false)
      if (result?.data?.status !== true) {
        return setError(
          copy(
            result?.error?.code === 'ORGANIZATION_SLUG_ALREADY_TAKEN'
              ? 'errors.slugTaken'
              : 'errors.slugCheckFailed'
          )
        )
      }
    }

    // An interrupted request can still commit. Only a confirmed refusal restores cleanup.
    const submitted = unused.current
    unused.current = undefined
    try {
      const team = await save.mutateAsync({ ...draft, organization: original, image })
      if (current === revision.current) onSaved(team.id)
    } catch (cause) {
      if (submitted && cause instanceof ProfileSaveRejected) {
        if (current === revision.current) unused.current = submitted
        else void releaseProfileUpload(submitted)
      }
      if (current !== revision.current) return
      const conflict =
        cause instanceof ProfileSaveRejected &&
        ['ORGANIZATION_SLUG_ALREADY_TAKEN', 'ORGANIZATION_ALREADY_EXISTS'].includes(cause.message)
      setError(copy(conflict ? 'errors.slugCollision' : 'errors.actionFailed'))
    }
  }

  return (
    <form
      className='overflow-y-auto bg-background py-6 [container-type:inline-size] sm:px-6'
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <fieldset
        className='grid min-w-0 grid-cols-1 gap-6 p-6 [@container(min-width:40rem)]:grid-cols-[280px_minmax(0,1fr)]'
        disabled={save.isPending || disabled}
      >
        <ProfileImageUpload
          label={copy('logo')}
          uploadingLabel={account('uploadingImage')}
          src={upload.previewUrl}
          alt={copy('logo')}
          upload={upload}
          disabled={busy || disabled}
        />
        <Card className='border-none shadow-none'>
          <CardHeader className='space-y-1 pb-5'>
            <CardTitle className='font-semibold text-lg'>
              {copy(original ? 'editProfile' : 'createTeam')}
            </CardTitle>
          </CardHeader>
          <CardContent className='space-y-5'>
            <div className='grid grid-cols-1 items-end gap-4 sm:grid-cols-2'>
              <div className='space-y-1'>
                <Label htmlFor='orgName'>{copy('teamName')}</Label>
                <Input
                  ref={nameInput}
                  id='orgName'
                  required
                  value={name}
                  onChange={(event) => {
                    edit()
                    setName(event.target.value)
                  }}
                />
              </div>
              <div className='space-y-1'>
                <Label htmlFor='orgSlug'>{copy('teamSlug')}</Label>
                <Input
                  id='orgSlug'
                  required
                  autoCapitalize='none'
                  value={slug}
                  onChange={(event) => {
                    edit()
                    setSlug(event.target.value)
                  }}
                />
              </div>
            </div>
            {error && (
              <p role='alert' className='text-destructive text-sm'>
                {error}
              </p>
            )}
            <div className='flex justify-end gap-2'>
              {onCancel && (
                <Button type='button' variant='outline' onClick={onCancel}>
                  {copy('cancel')}
                </Button>
              )}
              <Button
                type='submit'
                aria-busy={busy}
                disabled={busy || upload.isUploading || unchanged || !name || !slug}
              >
                {original
                  ? copy(busy ? 'updating' : 'saveProfile')
                  : copy(busy ? 'creating' : 'createTeam')}
              </Button>
            </div>
          </CardContent>
        </Card>
      </fieldset>
    </form>
  )
}
