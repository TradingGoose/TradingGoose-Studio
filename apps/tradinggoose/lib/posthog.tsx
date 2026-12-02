'use client'

import { useEffect } from 'react'
import { usePathname } from 'next/navigation'
import posthog from 'posthog-js'
import { useSession } from '@/lib/auth-client'
import { getEnv } from '@/lib/env'
import { isPostHogDisabled } from '@/lib/environment'

export function PostHogAnalytics() {
  const { data, isPending } = useSession()
  const isResetEmail = usePathname()?.endsWith('/reset-email')

  useEffect(() => {
    if (isPostHogDisabled() || (isResetEmail && window.location.hash)) return
    const key = getEnv('NEXT_PUBLIC_POSTHOG_KEY')
    if (!key) return

    if (!posthog.__loaded) {
      posthog.init(key, {
        api_host: '/ingest',
        ui_host: 'https://us.posthog.com',
        defaults: '2025-05-24',
        capture_pageview: true,
        capture_pageleave: false,
        capture_performance: false,
        session_recording: {
          maskAllInputs: false,
          maskInputOptions: {
            password: true,
            email: false,
          },
          recordCrossOriginIframes: false,
          recordHeaders: false,
          recordBody: false,
        },
        autocapture: {
          dom_event_allowlist: ['click', 'submit', 'change'],
          element_allowlist: ['button', 'a', 'input'],
        },
        capture_dead_clicks: false,
        enable_heatmaps: false,
      })
    }
    if (isPending) return
    try {
      if (data?.user) {
        posthog.identify(data.user.id, {
          email: data.user.email,
          name: data.user.name,
          email_verified: data.user.emailVerified,
          created_at: data.user.createdAt,
        })
      } else {
        posthog.reset()
      }
    } catch {}
  }, [data, isPending, isResetEmail])

  return null
}
