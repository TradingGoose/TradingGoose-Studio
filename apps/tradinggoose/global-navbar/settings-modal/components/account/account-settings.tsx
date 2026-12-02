'use client'

import { useState } from 'react'
import { Info, Loader2 } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useSaveUsername } from '@/components/auth/username-form'
import { VerifyCurrentEmail } from '@/components/auth/verify-current-email'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useAuthRedirectUrls } from '@/lib/auth/redirect-urls'
import {
  type CurrentEmailVerification,
  requestEmailChangeLink,
  useSession,
} from '@/lib/auth-client'
import { useGeneralStore } from '@/stores/settings/general/store'
import { ProfileNameField } from '../shared/profile-name-field'

function ResetLinkControl({
  label,
  description,
  sent,
  failed,
  send,
}: {
  label: string
  description: string
  sent: string
  failed: string
  send: () => Promise<string | undefined>
}) {
  const t = useTranslations('workspace.settingsModal.account')
  const [sending, setSending] = useState(false)
  const [status, setStatus] = useState<{ success: boolean; message: string } | null>(null)

  async function handleSend() {
    setSending(true)
    setStatus(null)
    try {
      const error = await send()
      setStatus({ success: !error, message: error || sent })
    } catch {
      setStatus({ success: false, message: failed })
    } finally {
      setSending(false)
    }
  }

  return (
    <div role='group' aria-label={label} className='rounded-sm border bg-muted/30 px-4 py-4'>
      <div className='flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between'>
        <div>
          <Label className='font-semibold text-sm'>{label}</Label>
          <p className='text-muted-foreground text-sm'>{description}</p>
        </div>
        <Button type='button' size='sm' onClick={handleSend} disabled={sending}>
          {sending && <Loader2 className='mr-2 h-4 w-4 animate-spin' />}
          {t(sending ? 'sending' : 'sendLink')}
        </Button>
      </div>
      {status && (
        <p
          role='status'
          className={`mt-3 text-sm ${status.success ? 'text-emerald-600' : 'text-destructive'}`}
        >
          {status.message}
        </p>
      )}
    </div>
  )
}

export function AccountSettings() {
  const { data: session } = useSession()
  const saveUsername = useSaveUsername()
  const authRedirectUrls = useAuthRedirectUrls()
  const tAccount = useTranslations('workspace.settingsModal.account')
  const userId = session?.user?.id ?? null
  const [verification, setVerification] = useState<CurrentEmailVerification | null>(null)

  // Telemetry state from general store
  const storeIsLoading = useGeneralStore((state) => state.isLoading)
  const telemetryEnabled = useGeneralStore((state) => state.telemetryEnabled)
  const isTelemetryLoading = useGeneralStore((state) => state.isTelemetryLoading)
  const setTelemetryEnabled = useGeneralStore((state) => state.setTelemetryEnabled)
  const isTelemetrySettingsLoading = storeIsLoading

  const handleTelemetryToggle = (checked: boolean) => {
    if (checked === telemetryEnabled || isTelemetryLoading) {
      return
    }

    void setTelemetryEnabled(checked)

    if (checked && typeof window !== 'undefined') {
      fetch('/api/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          category: 'consent',
          action: 'enable_from_settings',
          timestamp: new Date().toISOString(),
        }),
      }).catch(() => {
        // Silently fail - this is just telemetry
      })
    }
  }

  const email = session?.user?.email ?? ''

  const sendPasswordReset = async () => {
    if (!email) return tAccount('status.noEmail')
    const response = await fetch('/api/auth/forget-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, redirectTo: authRedirectUrls.passwordResetUrl() }),
    })
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}))
      const rawMessage = errorData?.message ?? errorData?.error?.message ?? errorData?.error
      if (
        typeof rawMessage === 'string' &&
        rawMessage.toLowerCase().includes('email is required')
      ) {
        return tAccount('status.noEmail')
      }
      return tAccount('status.passwordResetFailed')
    }
  }

  const sendEmailReset = async () => {
    if (!userId || !email) return tAccount('status.noEmail')
    setVerification(await requestEmailChangeLink(userId))
  }

  return (
    <div className='space-y-5 p-6'>
      <ProfileNameField id='username' value={session?.user?.username ?? ''} onSave={saveUsername} />
      {verification && verification.accountId === userId ? (
        <VerifyCurrentEmail {...verification} />
      ) : (
        <ResetLinkControl
          label={tAccount('emailAddress')}
          description={tAccount('emailResetDescription', { email: email || '—' })}
          sent={tAccount('status.emailResetSent')}
          failed={tAccount('status.emailResetFailed')}
          send={sendEmailReset}
        />
      )}
      <ResetLinkControl
        label={tAccount('passwordReset')}
        description={tAccount('passwordResetDescription')}
        sent={tAccount('status.passwordResetSent')}
        failed={tAccount('status.passwordResetFailed')}
        send={sendPasswordReset}
      />
      <TooltipProvider>
        <div className='flex flex-col gap-2'>
          <div className='flex items-center justify-between'>
            <div className='flex items-center gap-2'>
              <Label htmlFor='telemetry' className='font-normal'>
                {tAccount('telemetry.label')}
              </Label>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant='ghost'
                      size='sm'
                      className='h-7 p-1 text-gray-500'
                      aria-label={tAccount('telemetry.tooltipLabel')}
                      disabled={isTelemetrySettingsLoading || isTelemetryLoading}
                    >
                      <Info className='h-5 w-5' />
                    </Button>
                  }
                />
                <TooltipContent side='top' className='max-w-[300px] p-3'>
                  <p className='text-sm'>{tAccount('telemetry.tooltipBody')}</p>
                </TooltipContent>
              </Tooltip>
            </div>
            <Switch
              id='telemetry'
              checked={telemetryEnabled}
              onCheckedChange={handleTelemetryToggle}
              disabled={isTelemetrySettingsLoading || isTelemetryLoading}
            />
          </div>
          <p className='text-muted-foreground text-xs'>{tAccount('telemetry.body')}</p>
        </div>
      </TooltipProvider>
    </div>
  )
}
