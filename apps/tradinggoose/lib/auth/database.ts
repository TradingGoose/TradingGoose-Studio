import { hasRequestState, runWithAdapter } from '@better-auth/core/context'
import { db } from '@tradinggoose/db'
import * as schema from '@tradinggoose/db/schema'
import type { BetterAuthOptions, DBAdapter } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError } from 'better-auth/api'
import { bindEmailChangeUpdate } from '@/lib/auth/email-change'
import { handleNewUser } from '@/lib/billing/core/usage'
import {
  type OrganizationTransaction,
  withSubscriptionAdmission,
} from '@/lib/organization/admission'
import { requireOrganizationSsoEnabled } from '@/lib/sso/management'
import { ssoAdmission } from '@/lib/sso/options'

export const nativeAuthDatabase = (store: typeof db | OrganizationTransaction) =>
  drizzleAdapter(store, { provider: 'pg', schema })

export function authDatabase(options: BetterAuthOptions): DBAdapter {
  const adapter = bindEmailChangeUpdate(nativeAuthDatabase(db)(options))
  const database: DBAdapter = {
    ...adapter,
    // Password and OAuth signup call create on the transaction's adapter.
    transaction: (run) =>
      adapter.transaction((tx) =>
        run({
          ...tx,
          create: (input) => (input.model === 'user' ? database.create(input) : tx.create(input)),
        })
      ),
    async create<T extends Record<string, unknown>, R = T>(
      input: Parameters<DBAdapter['create']>[0]
    ): Promise<R> {
      if (input.model === 'user') {
        return db.transaction(async (tx) => {
          const writer = nativeAuthDatabase(tx)(options)
          const user = await writer.create<typeof input.data, R & { id: string }>(input)
          await handleNewUser(user.id, tx)
          return user
        })
      }
      if (input.model !== 'member') return adapter.create(input)
      const { userId, organizationId } = input.data
      return withSubscriptionAdmission({ userId, organizationId }, async (tx) => {
        const writer = nativeAuthDatabase(tx)(options)
        const where = [{ field: 'userId', value: userId }]
        const sameOrganization = await writer.findOne<R>({
          model: 'member',
          where: [...where, { field: 'organizationId', value: organizationId }],
          select: input.select,
        })
        if (sameOrganization) return sameOrganization
        if (await writer.findOne({ model: 'member', where, select: ['id'] })) {
          throw new APIError('FORBIDDEN', { message: 'Already a member of an organization' })
        }

        const source = (await hasRequestState()) ? await ssoAdmission.get() : null
        if (!source || source.organizationId !== organizationId || source.userId !== userId)
          return writer.create(input)
        if (
          await writer.findOne({
            model: 'invitation',
            where: [
              { field: 'organizationId', value: organizationId },
              { field: 'email', value: source.email.toLowerCase() },
              { field: 'status', value: 'pending' },
              { field: 'expiresAt', value: new Date(), operator: 'gt' },
            ],
          })
        ) {
          throw new APIError('CONFLICT', { message: 'Accept your pending organization invitation' })
        }
        await requireOrganizationSsoEnabled(organizationId, tx)
        // SSO creates through the adapter. Bind the native member hook to this admission transaction.
        const { createProfileAuth } = await import('@/lib/auth')
        return runWithAdapter(writer as Parameters<typeof runWithAdapter>[0], () =>
          createProfileAuth(tx).api.addMember({ body: { organizationId, userId, role: 'member' } })
        ) as Promise<R>
      })
    },
  }
  return database
}
