/** @vitest-environment jsdom */
import { act } from 'react'
import { user } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { Instagram, Link2 } from 'lucide-react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FacebookIcon,
  GithubIcon,
  LinkedInIcon,
  xIcon as XIcon,
  YouTubeIcon,
} from '@/components/icons/icons'
import { buttonVariants } from '@/components/ui/button'
import Profile, { generateMetadata } from '@/app/[locale]/(landing)/users/[username]/page'

const mocks = vi.hoisted(() => ({ select: vi.fn(), where: vi.fn(), limit: vi.fn() }))
vi.mock('@tradinggoose/db', () => ({ db: { select: mocks.select } }))
vi.mock('next-intl/server', () => ({ getLocale: () => 'es' }))
vi.mock('@/app/fonts/soehne/soehne', () => ({ soehne: { className: 'soehne' } }))
vi.mock('@/app/(landing)/components/nav/public-nav', () => ({ default: () => <nav /> }))
vi.mock('@/app/(landing)/components/footer/footer', () => ({
  default: ({ fullWidth }: { fullWidth: boolean }) => <footer data-wide={fullWidth} />,
}))
vi.mock('@/lib/urls/utils', () => ({ getBaseUrl: () => 'https://profiles.example' }))

const row = {
  name: 'Jane Doe',
  username: 'jane.doe',
  image: null as string | null,
  profile: {
    about: '<b>Journal</b>\nSecond line',
    profileLinks: ['https://b.test', 'https://a.test', 'https://b.test'],
  },
}
const props = { params: Promise.resolve({ username: 'Jane.Doe' }) }
const githubAvatar = 'https://avatars.githubusercontent.com/u/1'
const blockedAvatar = 'https://avatar.example.org/test.png'

describe('localized public profile', () => {
  beforeEach(() => {
    mocks.select.mockReturnValue({ from: () => ({ where: mocks.where }) })
    mocks.where.mockReturnValue({ limit: mocks.limit })
    mocks.limit.mockResolvedValue([row])
  })

  it('selects only public fields and renders escaped text, ordered links and landing chrome', async () => {
    const html = renderToStaticMarkup(await Profile(props))
    expect(mocks.select).toHaveBeenCalledWith({
      name: user.name,
      username: user.username,
      image: user.image,
      profile: user.profile,
    })
    expect(mocks.where).toHaveBeenCalledWith(eq(user.username, 'jane.doe'))
    expect(html).toContain('@jane.doe')
    expect(html).toContain('&lt;b&gt;Journal&lt;/b&gt;\nSecond line')
    expect(html).toContain('whitespace-pre-wrap')
    expect([...html.matchAll(/<a href="([^"]+)"/g)].map((match) => match[1])).toEqual(
      row.profile.profileLinks
    )
    expect(html.match(/<nav/g)).toHaveLength(1)
    expect(html.match(/<footer data-wide="true"/g)).toHaveLength(1)
    expect((await generateMetadata(props)).alternates?.canonical).toBe(
      'https://profiles.example/es/users/jane.doe'
    )
  })

  it.each([
    [githubAvatar, row.profile.about, githubAvatar],
    [
      '/api/files/serve/s3/private-key.webp?context=general',
      row.profile.about,
      '/api/users/jane.doe/avatar',
    ],
    [null, null, null],
  ])('builds profile share cards for image %s', async (image, about, expectedImage) => {
    mocks.limit.mockResolvedValue([{ ...row, image, profile: { ...row.profile, about } }])
    const metadata = await generateMetadata(props)
    const preview = {
      title: row.name,
      description: about || '@jane.doe',
      images: expectedImage ? [{ url: expectedImage, alt: row.name }] : [],
    }
    expect(metadata.twitter).toEqual({ ...preview, card: 'summary' })
    expect(metadata.openGraph).toMatchObject({ ...preview, type: 'profile' })
  })

  it('shows an accessible house icon button for each saved destination in order', async () => {
    const destinations = [
      ['https://www.facebook.com/jane', FacebookIcon],
      ['https://instagram.com/jane', Instagram],
      ['https://www.linkedin.com/in/jane', LinkedInIcon],
      ['https://www.youtube.com/@jane', YouTubeIcon],
      ['https://youtu.be/example', YouTubeIcon],
      ['https://github.com/jane', GithubIcon],
      ['https://x.com/jane', XIcon],
      ['https://twitter.com/jane', XIcon],
      ['https://github.com.example.org/research', Link2],
      ['https://instagram.com/jane', Instagram],
    ] as const
    const profileLinks = destinations.map(([url]) => url)
    mocks.limit.mockResolvedValue([{ ...row, profile: { ...row.profile, profileLinks } }])
    const page = document.createElement('div')
    page.innerHTML = renderToStaticMarkup(await Profile(props))
    const links = [...page.querySelectorAll('aside li > a')]
    expect(links.map((link) => link.getAttribute('href'))).toEqual(profileLinks)
    for (const [index, [url, Icon]] of destinations.entries()) {
      const link = links[index]
      expect(link).toHaveAccessibleName(url)
      expect(link).toHaveAttribute('title', url)
      expect(link.className).toBe(buttonVariants({ variant: 'outline', size: 'icon' }))
      expect(link.innerHTML).toBe(renderToStaticMarkup(<Icon aria-hidden='true' />))
    }
  })

  it.each([
    ['load', githubAvatar, githubAvatar],
    ['error', githubAvatar, githubAvatar],
    ['error', blockedAvatar, blockedAvatar],
    ['load', '/api/files/serve/s3/private-key.png?context=general', '/api/users/jane.doe/avatar'],
  ] as const)('handles image %s for %s with the house Avatar', async (event, image, expected) => {
    mocks.limit.mockResolvedValue([{ ...row, image }])
    const preloader = document.createElement('img')
    function MockImage() {
      return preloader
    }
    vi.stubGlobal('Image', MockImage)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      await act(async () => root.render(await Profile(props)))
      const fallbackSelector = '[data-slot="avatar-fallback"]'
      expect(container.querySelector(fallbackSelector)).toBeVisible()
      expect(container.querySelector('[data-slot="avatar-image"]')).toBeNull()
      expect(preloader).toHaveAttribute('src', expected)
      expect(preloader[`on${event}`]).toBeTypeOf('function')
      await act(async () => {
        preloader.dispatchEvent(new Event(event))
      })

      const photo = container.querySelector('[data-slot="avatar-image"]')
      const fallback = container.querySelector(fallbackSelector)
      if (event === 'load') {
        expect(photo).toBeVisible()
        expect(photo).toHaveAccessibleName(row.name)
        expect(photo).toHaveAttribute('src', expected)
        expect(fallback).toBeNull()
      } else {
        expect(photo).toBeNull()
        expect(fallback).toBeVisible()
        expect(fallback).toHaveTextContent('JD')
      }
      expect(container.innerHTML).not.toContain('private-key')
      if (image.startsWith('/api/')) {
        const getImage = vi.fn().mockResolvedValueOnce(new Response('replacement image'))
        const revokeObjectURL = vi.fn()
        vi.stubGlobal('fetch', getImage)
        vi.stubGlobal(
          'URL',
          class extends URL {
            static createObjectURL = () => 'blob:replacement'
            static revokeObjectURL = revokeObjectURL
          }
        )
        mocks.limit.mockResolvedValue([{ ...row, name: 'New Name', image }])
        await act(async () => root.render(await Profile(props)))
        expect(getImage).not.toHaveBeenCalled()
        preloader.removeAttribute('src')
        mocks.limit.mockResolvedValue([
          {
            ...row,
            image: '/api/files/serve/s3/replacement.png?context=general',
          },
        ])
        await act(async () => root.render(await Profile(props)))
        expect(getImage).toHaveBeenCalledExactlyOnceWith(expected, {
          cache: 'no-store',
          signal: expect.any(AbortSignal),
        })
        expect(preloader).toHaveAttribute('src', expected)
        expect(preloader).toHaveAttribute('srcset', 'blob:replacement')
        await act(async () => {
          preloader.dispatchEvent(new Event('load'))
        })
        expect(container.querySelector('[data-slot="avatar-image"]')).toHaveAttribute(
          'src',
          expected
        )
        mocks.limit.mockResolvedValue([row])
        await act(async () => root.render(await Profile(props)))
        expect(container.querySelector(fallbackSelector)).toBeVisible()
        expect(container.querySelector('[data-slot="avatar-image"]')).toBeNull()
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:replacement')
      }
    } finally {
      await act(async () => root.unmount())
      container.remove()
      vi.unstubAllGlobals()
    }
  })

  it('uses native notFound for unknown usernames', async () => {
    mocks.limit.mockResolvedValue([])
    await expect(Profile(props)).rejects.toMatchObject({ digest: 'NEXT_HTTP_ERROR_FALLBACK;404' })
  })
})
