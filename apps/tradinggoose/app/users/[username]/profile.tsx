import { createHash } from 'node:crypto'
import { type ComponentType, cache, type SVGProps } from 'react'
import { db } from '@tradinggoose/db'
import { user } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { Instagram, Link2 } from 'lucide-react'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { getLocale } from 'next-intl/server'
import {
  FacebookIcon,
  GithubIcon,
  LinkedInIcon,
  xIcon as XIcon,
  YouTubeIcon,
} from '@/components/icons/icons'
import { buttonVariants } from '@/components/ui/button'
import Footer from '@/app/(landing)/components/footer/footer'
import PublicNav from '@/app/(landing)/components/nav/public-nav'
import { soehne } from '@/app/fonts/soehne/soehne'
import { getPublicCopy } from '@/i18n/public-copy'
import { buildLocalizedAlternates, getOpenGraphLocale, localizeSiteUrl } from '@/i18n/utils'
import { ProfileAvatar } from './profile-avatar'

type ProfileProps = { params: Promise<{ username: string }> }

const socialIcons = new Map<string, ComponentType<SVGProps<SVGSVGElement>>>([
  ['facebook.com', FacebookIcon],
  ['instagram.com', Instagram],
  ['linkedin.com', LinkedInIcon],
  ['youtube.com', YouTubeIcon],
  ['youtu.be', YouTubeIcon],
  ['github.com', GithubIcon],
  ['x.com', XIcon],
  ['twitter.com', XIcon],
])

const getPublicProfile = cache(async (username: string) => {
  const [profile] = await db
    .select({
      name: user.name,
      username: user.username,
      image: user.image,
      profile: user.profile,
    })
    .from(user)
    .where(eq(user.username, username.toLowerCase()))
    .limit(1)
  if (!profile?.username) notFound()
  const { image } = profile
  const uploadPath = image?.startsWith('/api/files/serve/') ? image : undefined
  const avatarSrc = uploadPath
    ? `/api/users/${profile.username}/avatar`
    : image && /^https?:\/\//i.test(image)
      ? image
      : undefined
  const uploadId = uploadPath ? createHash('sha256').update(uploadPath).digest('hex') : undefined
  return { ...profile, avatarSrc, uploadId }
})

export async function generateMetadata({ params }: ProfileProps): Promise<Metadata> {
  const {
    name,
    username,
    avatarSrc,
    profile: { about },
  } = await getPublicProfile((await params).username)
  const locale = await getLocale()
  const path = `/users/${username}`
  const description = about || `@${username}`
  const preview = {
    title: name,
    description,
    images: avatarSrc ? [{ url: avatarSrc, alt: name }] : [],
  }
  return {
    title: name,
    description,
    alternates: buildLocalizedAlternates(locale, path),
    openGraph: {
      ...preview,
      type: 'profile',
      url: localizeSiteUrl(locale, path),
      locale: getOpenGraphLocale(locale),
    },
    twitter: { ...preview, card: 'summary' },
  }
}

export default async function Profile({ params }: ProfileProps) {
  const {
    name,
    username,
    uploadId,
    avatarSrc,
    profile: { about, profileLinks },
  } = await getPublicProfile((await params).username)
  const copy = getPublicCopy(await getLocale()).workspace.settingsModal.profile

  return (
    <div className={soehne.className}>
      <PublicNav />
      <main className='mx-auto grid w-full max-w-6xl gap-8 p-6 sm:gap-12 sm:p-8 lg:grid-cols-3 lg:py-24'>
        <aside className='mx-auto w-full max-w-xs space-y-5 self-start lg:sticky lg:top-24'>
          <ProfileAvatar src={avatarSrc} uploadId={uploadId} name={name} />
          {profileLinks.length > 0 && (
            <ul
              aria-label={copy.links}
              className='flex flex-wrap items-center justify-center gap-3'
            >
              {profileLinks.map((url, index) => {
                const hostname = new URL(url).hostname.replace(/^www\./, '')
                const Icon = socialIcons.get(hostname) ?? Link2
                return (
                  <li key={`${index}-${url}`}>
                    <a
                      href={url}
                      target='_blank'
                      rel='noopener noreferrer'
                      aria-label={url}
                      title={url}
                      className={buttonVariants({ variant: 'outline', size: 'icon' })}
                    >
                      <Icon aria-hidden='true' />
                    </a>
                  </li>
                )
              })}
            </ul>
          )}
        </aside>
        <article className='min-w-0 break-words lg:col-span-2'>
          <h1 className='font-semibold text-4xl tracking-tight'>{name}</h1>
          <p className='mt-2 text-muted-foreground text-xl'>@{username}</p>
          {about && (
            <section className='mt-8'>
              <h2 className='font-semibold text-2xl'>{copy.about}</h2>
              <p className='mt-3 whitespace-pre-wrap leading-7'>{about}</p>
            </section>
          )}
        </article>
      </main>
      <Footer fullWidth />
    </div>
  )
}
