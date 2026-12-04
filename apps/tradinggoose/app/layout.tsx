import { NextIntlClientProvider } from 'next-intl'
import { getLocale } from 'next-intl/server'
import { PublicEnvScript } from 'next-runtime-env'
import { TooltipProvider } from '@/components/ui/tooltip'
import { isTelemetryDisabled } from '@/lib/environment'
import { PostHogAnalytics } from '@/lib/posthog'
import { SessionProvider } from '@/lib/session/session-context'
import { AppBootstrap } from '@/app/app-bootstrap'
import { AppCommandMenu, ThemedToaster } from '@/app/app-command-menu'
import { QueryProvider } from '@/app/query-provider'
import { ThemeProvider } from '@/app/theme-provider'
import { ZoomPrevention } from '@/app/zoom-prevention'
import { getClientMessages } from '@/i18n/public-copy'
import 'monaco-editor/min/vs/editor/editor.main.css'
import '@/app/globals.css'

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const locale = await getLocale()

  return (
    <html
      lang={locale}
      data-telemetry-disabled={isTelemetryDisabled() ? '1' : '0'}
      suppressHydrationWarning
    >
      <head>
        <PublicEnvScript disableNextScript />
        <meta name='color-scheme' content='light dark' />
        <meta name='format-detection' content='telephone=no' />
      </head>
      <body suppressHydrationWarning>
        <ThemeProvider>
          <QueryProvider>
            <SessionProvider>
              <PostHogAnalytics />
              <NextIntlClientProvider
                key={locale}
                locale={locale}
                messages={getClientMessages(locale)}
              >
                <AppBootstrap />
                <TooltipProvider delay={100} timeout={0}>
                  <ZoomPrevention />
                  <div className='isolate'>{children}</div>
                  <AppCommandMenu />
                  <ThemedToaster />
                </TooltipProvider>
              </NextIntlClientProvider>
            </SessionProvider>
          </QueryProvider>
        </ThemeProvider>
      </body>
    </html>
  )
}
