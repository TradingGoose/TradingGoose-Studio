import { type NextRequest, NextResponse } from 'next/server'
import { ZodError } from 'zod'
import { claimFirstSystemAdmin, getSystemAdminAccess } from '@/lib/admin/access'
import {
  type AdminSystemSettingsMutationInput,
  adminSystemSettingsMutationSchema,
} from '@/lib/admin/system-settings/mutations'
import { backfillDefaultUserSubscriptions } from '@/lib/billing/core/subscription'
import { getBillingGateState, isBillingConfigurationReady } from '@/lib/billing/settings'
import { createLogger } from '@/lib/logs/console/logger'
import { getReasoningOptions } from '@/lib/mastra/native-reasoning'
import { getModelProviders } from '@/lib/mastra/providers'
import { isLanguageModel } from '@/lib/mastra/registry'
import {
  getResolvedSystemSettings,
  type ResolvedSystemSettings,
  TriggerExecutionBusyError,
  upsertSystemSettings,
} from '@/lib/system-settings/service'
import { isTriggerConfigurationReady } from '@/lib/trigger/settings'
import { generateRequestId } from '@/lib/utils'
import { ADMIN_ERROR_CODES } from '@/app/admin/constants'

const logger = createLogger('AdminSystemSettingsAPI')

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
}

export const dynamic = 'force-dynamic'

export async function GET() {
  const requestId = generateRequestId()

  try {
    const access = await getSystemAdminAccess()
    if (!access.isAuthenticated) {
      logger.warn(`[${requestId}] Unauthorized admin system settings access attempt`)
      return NextResponse.json(
        { error: 'Unauthorized', code: ADMIN_ERROR_CODES.UNAUTHORIZED },
        { status: 401, headers: NO_STORE_HEADERS }
      )
    }

    const userId = access.userId
    if (!userId) {
      return NextResponse.json(
        { error: 'Unauthorized', code: ADMIN_ERROR_CODES.UNAUTHORIZED },
        { status: 401, headers: NO_STORE_HEADERS }
      )
    }

    if (!access.isSystemAdmin && !access.canBootstrapSystemAdmin) {
      logger.warn(`[${requestId}] Forbidden admin system settings access attempt`, { userId })
      return NextResponse.json(
        { error: 'Forbidden', code: ADMIN_ERROR_CODES.FORBIDDEN },
        { status: 403, headers: NO_STORE_HEADERS }
      )
    }

    if (!access.isSystemAdmin && access.canBootstrapSystemAdmin) {
      const claimed = await claimFirstSystemAdmin(userId)
      if (!claimed) {
        logger.warn(`[${requestId}] Bootstrap admin claim lost`, { userId })
        return NextResponse.json(
          { error: 'Forbidden', code: ADMIN_ERROR_CODES.FORBIDDEN },
          { status: 403, headers: NO_STORE_HEADERS }
        )
      }
    }

    const [snapshot, billingGate, billingReady, triggerReady] = await Promise.all([
      getResolvedSystemSettings(),
      getBillingGateState(),
      isBillingConfigurationReady(),
      isTriggerConfigurationReady(),
    ])
    return NextResponse.json(
      serializeSnapshot(snapshot, billingGate.stripeConfigured, billingReady, triggerReady),
      {
        status: 200,
        headers: NO_STORE_HEADERS,
      }
    )
  } catch (error) {
    logger.error(`[${requestId}] Failed to load admin system settings`, error)
    return NextResponse.json(
      {
        error: 'Failed to load system settings',
        code: ADMIN_ERROR_CODES.FAILED_TO_LOAD_SYSTEM_SETTINGS,
      },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}

export async function PATCH(request: NextRequest) {
  const requestId = generateRequestId()

  try {
    const access = await getSystemAdminAccess()
    if (!access.isAuthenticated) {
      logger.warn(`[${requestId}] Unauthorized admin system settings update attempt`)
      return NextResponse.json(
        { error: 'Unauthorized', code: ADMIN_ERROR_CODES.UNAUTHORIZED },
        { status: 401, headers: NO_STORE_HEADERS }
      )
    }

    const userId = access.userId
    if (!userId) {
      return NextResponse.json(
        { error: 'Unauthorized', code: ADMIN_ERROR_CODES.UNAUTHORIZED },
        { status: 401, headers: NO_STORE_HEADERS }
      )
    }

    if (!access.isSystemAdmin && !access.canBootstrapSystemAdmin) {
      logger.warn(`[${requestId}] Forbidden admin system settings update attempt`, { userId })
      return NextResponse.json(
        { error: 'Forbidden', code: ADMIN_ERROR_CODES.FORBIDDEN },
        { status: 403, headers: NO_STORE_HEADERS }
      )
    }

    if (!access.isSystemAdmin && access.canBootstrapSystemAdmin) {
      const claimed = await claimFirstSystemAdmin(userId)
      if (!claimed) {
        logger.warn(`[${requestId}] Bootstrap admin claim lost`, { userId })
        return NextResponse.json(
          { error: 'Forbidden', code: ADMIN_ERROR_CODES.FORBIDDEN },
          { status: 403, headers: NO_STORE_HEADERS }
        )
      }
    }

    const body = await request.json()
    const payload = adminSystemSettingsMutationSchema.parse(body)
    if (payload.copilot) {
      const providers = getModelProviders()
      const issues = payload.copilot.models.flatMap((row, index) => {
        const field = !Object.hasOwn(providers, row.provider)
          ? 'provider'
          : !providers[row.provider].models.includes(row.model) ||
              !isLanguageModel(row.provider, row.model, true) ||
              !getReasoningOptions(`${row.provider}/${row.model}`)?.[0]?.values.length
            ? 'model'
            : undefined
        return field
          ? [
              {
                code: 'custom' as const,
                message:
                  field === 'provider'
                    ? 'Select an available model provider'
                    : 'Select a language model with function tools and active reasoning levels for Copilot',
                path: ['copilot', 'models', index, field],
              },
            ]
          : []
      })
      if (issues.length) throw new ZodError(issues)
    }
    const [currentSettings, billingGate, billingReady, triggerReady] = await Promise.all([
      getResolvedSystemSettings(),
      getBillingGateState(),
      isBillingConfigurationReady(),
      isTriggerConfigurationReady(),
    ])
    const isEnablingBilling =
      hasPayloadField(payload, 'billingEnabled') &&
      payload.billingEnabled &&
      !currentSettings.billingEnabled

    if (isEnablingBilling && !billingGate.stripeConfigured) {
      return NextResponse.json(
        {
          error: 'Billing cannot be enabled until STRIPE_SECRET_KEY is configured.',
          code: ADMIN_ERROR_CODES.BILLING_NOT_CONFIGURED,
        },
        { status: 409, headers: NO_STORE_HEADERS }
      )
    }
    if (isEnablingBilling && !billingReady) {
      return NextResponse.json(
        {
          error:
            'Billing cannot be enabled until an active public default user tier is configured.',
          code: ADMIN_ERROR_CODES.BILLING_NOT_READY,
        },
        { status: 409, headers: NO_STORE_HEADERS }
      )
    }

    const isEnablingTriggerDev =
      hasPayloadField(payload, 'triggerDevEnabled') &&
      payload.triggerDevEnabled &&
      !currentSettings.triggerDevEnabled

    if (isEnablingTriggerDev && !triggerReady) {
      return NextResponse.json(
        {
          error:
            'Trigger.dev cannot be enabled until TRIGGER_PROJECT_ID and TRIGGER_SECRET_KEY are configured.',
          code: ADMIN_ERROR_CODES.TRIGGER_NOT_READY,
        },
        { status: 409, headers: NO_STORE_HEADERS }
      )
    }

    const snapshot = await upsertSystemSettings(payload)

    if (isEnablingBilling) {
      await backfillDefaultUserSubscriptions()
    }

    return NextResponse.json(
      serializeSnapshot(snapshot, billingGate.stripeConfigured, billingReady, triggerReady),
      {
        status: 200,
        headers: NO_STORE_HEADERS,
      }
    )
  } catch (error) {
    if (error instanceof TriggerExecutionBusyError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 409, headers: NO_STORE_HEADERS }
      )
    }

    if (error instanceof ZodError) {
      logger.warn(`[${requestId}] Invalid admin system settings payload`, {
        errors: error.issues,
      })
      return NextResponse.json(
        {
          error: 'Invalid request data',
          code: ADMIN_ERROR_CODES.INVALID_REQUEST_DATA,
          details: error.issues,
        },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    logger.error(`[${requestId}] Failed to update admin system settings`, error)
    return NextResponse.json(
      {
        error: 'Failed to update system settings',
        code: ADMIN_ERROR_CODES.FAILED_TO_UPDATE_SYSTEM_SETTINGS,
      },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}

function hasPayloadField<Key extends keyof AdminSystemSettingsMutationInput>(
  payload: AdminSystemSettingsMutationInput,
  key: Key
): payload is AdminSystemSettingsMutationInput &
  Required<Pick<AdminSystemSettingsMutationInput, Key>> {
  return Object.hasOwn(payload, key)
}

function serializeSnapshot(
  snapshot: ResolvedSystemSettings,
  stripeConfigured: boolean,
  billingReady: boolean,
  triggerReady: boolean
) {
  return {
    registrationMode: snapshot.registrationMode,
    billingEnabled: stripeConfigured ? snapshot.billingEnabled : false,
    stripeConfigured,
    billingReady,
    triggerDevEnabled: snapshot.triggerDevEnabled,
    triggerReady,
    allowPromotionCodes: snapshot.allowPromotionCodes,
    emailDomain: snapshot.emailDomain,
    fromEmailAddress: snapshot.fromEmailAddress ?? '',
    copilot: snapshot.copilot,
  }
}
