import { cache } from 'react'
import { db } from '@tradinggoose/db'
import { user } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { ExternalLink } from 'lucide-react'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { getLocale } from 'next-intl/server'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import Footer from '@/app/(landing)/components/footer/footer'
import PublicNav from '@/app/(landing)/components/nav/public-nav'
import { soehne } from '@/app/fonts/soehne/soehne'
import { getInitials } from '@/global-navbar/utils'
import { getPublicCopy } from '@/i18n/public-copy'
import { buildLocalizedAlternates, getOpenGraphLocale, localizeSiteUrl } from '@/i18n/utils'

type ProfileProps = { params: Promise<{ username: string }> }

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
  const avatarSrc = image?.startsWith('/api/files/serve/')
    ? `/api/users/${profile.username}/avatar`
    : image && /^https?:\/\//i.test(image)
      ? image
      : undefined
  return { ...profile, avatarSrc }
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
    avatarSrc,
    profile: { about, profileLinks },
  } = await getPublicProfile((await params).username)
  const copy = getPublicCopy(await getLocale()).workspace.settingsModal.profile

  return (
    <div className={soehne.className}>
      <PublicNav />
      <main className='mx-auto grid max-w-6xl gap-x-12 gap-y-7 px-5 py-8 sm:px-8 sm:py-16 lg:grid-cols-[300px_minmax(0,1fr)] lg:py-24'>
        <aside className='mx-auto w-full max-w-xs space-y-5 self-start lg:sticky lg:top-24'>
          <Avatar className='aspect-square h-auto w-full rounded-md border bg-muted'>
            {avatarSrc && <AvatarImage src={avatarSrc} alt={name} className='object-cover' />}
            <AvatarFallback className='rounded-md text-5xl'>{getInitials(name)}</AvatarFallback>
          </Avatar>
          {profileLinks.length > 0 && (
            <ul aria-label={copy.links} className='space-y-2'>
              {profileLinks.map((url, index) => (
                <li key={`${index}-${url}`}>
                  <a
                    href={url}
                    target='_blank'
                    rel='noopener noreferrer'
                    className='flex items-center gap-2 rounded-md px-2 py-1 text-sm hover:underline focus-visible:ring-2'
                  >
                    <ExternalLink aria-hidden='true' className='size-4 shrink-0' />
                    <span className='min-w-0 [overflow-wrap:anywhere]'>{url}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </aside>
        <article className='min-w-0 [overflow-wrap:anywhere]'>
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
