import { AsyncLocalStorage } from 'node:async_hooks'
import { betterAuth } from 'better-auth'
import { organization, testUtils } from 'better-auth/plugins'
import { getTableName, SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import Stripe from 'stripe'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { checkServerSideUsageLimits } from '@/lib/billing/calculations/usage-monitor'
import { accrueUserUsageCost } from '@/lib/billing/usage-accrual'
import { resolveWorkspaceBillingContext } from '@/lib/billing/workspace-billing'
import { executeFunctionRequest } from '@/lib/function/execution'
import { GET as authGet, POST as authPost } from '@/app/api/auth/[...all]/route'
import { DELETE as deleteTeam } from '@/app/api/organizations/[id]/route'
import { executePendingExecutionRun } from '@/background/pending-execution-worker'

vi.mock('@/lib/environment', async (original) => ({ ...(await original<object>()), isProd: true }))

type Row = Record<string, any>
export type Tables = Record<string, Row[]>
const f = vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
  const initialState = () => ({
    stripeSubscriptions: [] as Stripe.Subscription[],
    currentSubscriptions: new Map<string, Stripe.Subscription>(),
    tail: Promise.resolve(),
    billingEnabled: true,
    threshold: 50,
    held: false,
    compare: (value: unknown, cap: number) => Number(value) >= cap,
    add: (value: unknown, delta: unknown) => String(Number(value) + Number(delta)),
    failCommit: false,
    failure: '',
    transactionOptions: [] as unknown[],
    events: [] as string[],
    queries: [] as { sql: string; params: unknown[] }[],
  })
  return {
    initialState,
    ...initialState(),
    tables: {} as Tables,
    getSession: vi.fn(),
    updateSubscription: vi.fn(),
    invoice: vi.fn(),
    listInvoices: vi.fn(),
    updateInvoice: vi.fn(),
    updateLine: vi.fn(),
    retrieveInvoice: vi.fn(),
    item: vi.fn(),
    finalize: vi.fn(),
    afterLock: vi.fn(),
    fileInserted: vi.fn(),
    trigger: vi.fn(),
    embed: vi.fn(),
    render: vi.fn(),
    error: vi.fn(),
    writes: vi.fn(),
    portal: vi.fn(),
    configurations: { list: vi.fn(), create: vi.fn(), update: vi.fn() },
    prepareMail: vi.fn(),
    mail: vi.fn(),
    native: vi.fn(),
    verify: vi.fn(),
    retrieve: vi.fn(),
    customerCreate: vi.fn(),
    customerSearch: vi.fn(),
    customerRetrieve: vi.fn(),
    customerUpdate: vi.fn(),
    sessions: { create: vi.fn(), retrieve: vi.fn(), list: vi.fn(), expire: vi.fn() },
  }
})
const camel = (name: string) =>
  name === 'display_name' ? 'name' : name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())
const compile = (condition: SQL) => new PgDialect().sqlToQuery(condition)
function matching(table: string, condition: SQL | undefined, tables: Tables) {
  const rows = tables[table] ?? []
  if (!condition) return rows
  const query = compile(condition)
  f.queries.push(query)
  const matches = (row: Row, expression: string): boolean => {
    const marker = expression.match(/^"subscription"\."metadata"->>'(\w+)' is not null$/)
    if (marker) return row.metadata?.[marker[1]] != null
    // Evaluate the emitted boolean groups.
    for (const operator of [' or ', ' and ']) {
      let depth = 0
      for (let i = 0; i < expression.length; i++) {
        if (expression[i] === '(') depth++
        if (expression[i] === ')') depth--
        if (depth === 0 && expression.startsWith(operator, i)) {
          const left = matches(row, expression.slice(0, i))
          const right = matches(row, expression.slice(i + operator.length))
          return operator === ' or ' ? left || right : left && right
        }
      }
    }
    const accounted = expression.match(
      /^"idempotency_key"\."result"::jsonb @> '\{"accounted":(true|false)\}'::jsonb$/
    )
    if (accounted) return row.result?.accounted === (accounted[1] === 'true')
    const actor = expression.match(
      /^"workflow_execution_logs"\."execution_data"->'environment'->>'userId' = \$(\d+)$/
    )
    if (actor) return row.executionData.environment.userId === query.params[Number(actor[1]) - 1]
    const payment = expression.match(
      /^\("subscription"\."metadata"->'invoicePayments'\)::jsonb @> \$(\d+)::jsonb$/
    )
    if (payment) {
      const [filter] = JSON.parse(query.params[Number(payment[1]) - 1] as string)
      return (
        row.metadata?.invoicePayments?.some((p: Row) =>
          Object.entries(filter).every(([field, value]) => p[field] === value)
        ) ?? false
      )
    }
    const retained = expression.match(
      /^\("subscription"\."metadata"->'usageSettlements'\)::jsonb @\? \$(\d+)::jsonpath$/
    )
    if (retained) {
      const path = query.params[Number(retained[1]) - 1]
      return Object.values<Row>(row.metadata?.usageSettlements ?? {}).some(
        ({ subscription, sharedPeriod, closedBy }) =>
          (closedBy && path === `$.* ? (@.closedBy == ${JSON.stringify(closedBy)})`) ||
          (sharedPeriod && path === `$.* ? (@.sharedPeriod == ${JSON.stringify(sharedPeriod)})`) ||
          path ===
            `$.* ? (@.subscription.stripeSubscriptionId == ${JSON.stringify(subscription.stripeSubscriptionId)})`
      )
    }
    if (expression.startsWith('(')) return matches(row, expression.slice(1, -1))
    const zeroPrice = expression.match(
      /^coalesce\("system_billing_tier"\."((?:monthly|yearly)_price_usd)", '0'\)::numeric = 0$/
    )
    if (zeroPrice) return Number(row[camel(zeroPrice[1])] ?? 0) === 0
    if (expression.startsWith('exists (select 1 from "knowledge_base"')) {
      const [baseId, workspaceId] = query.params.slice(-2)
      return tables.knowledge_base.some(
        (base) => base.id === baseId && base.workspaceId === workspaceId
      )
    }
    const term = expression.match(/^"\w+"\."(\w+)" (=|<>|<=|<|in|is null|is not null)(.*)$/)
    if (!term) throw new Error(`Unsupported mock predicate: ${expression}`)
    const [, column, operator, parameters] = term
    const value = row[camel(column)]
    if (operator === 'is null') return value === null || value === undefined
    if (operator === 'is not null') return value !== null && value !== undefined
    const values = [...parameters.matchAll(/\$(\d+)/g)].map(([, n]) => query.params[Number(n) - 1])
    if (operator === '<=') return value <= new Date(values[0] as string)
    if (operator === '<') return value < new Date(values[0] as string)
    return operator === '<>' ? value !== values[0] : values.includes(value)
  }
  return rows.filter((row) => matches(row, query.sql))
}
function amounts(statement: SQL) {
  const { sql, params } = compile(statement)
  const [a, b, c, d, e] = params.map(Number)
  if (sql.includes('as delta')) {
    expect(sql).toContain(
      'round(sum(greatest(0, cost::numeric - $2::numeric * $3::numeric)) * 100)'
    )
    const costs: string[] = JSON.parse(params[3] as string)
    const total = costs.reduce((n, cost) => n + Math.max(0, Number(cost) - b * c), 0)
    const amount = new Intl.NumberFormat('en-US', {
      maximumFractionDigits: 2,
      useGrouping: false,
    }).format(Number(total.toFixed(12)))
    expect(sql).toContain(
      'round((select max(amount::numeric) from jsonb_array_elements_text($1::jsonb) as totals(amount)) * 100)'
    )
    const cents = Math.round(Math.max(...JSON.parse(params[0] as string)) * 100)
    expect(sql).toContain(
      'where (total > reported and total - reported >= $5::numeric * 100) or $6'
    )
    const delta = Math.round(Number(amount) * 100) - cents
    expect(sql).toContain('or (total <= reported and $7)')
    return (delta > 0 && delta >= e * 100) ||
      params[5] === true ||
      (delta <= 0 && params[6] === true)
      ? [{ cents: String(cents), delta: String(delta), amount }]
      : []
  }
  if (sql.trim() === 'select trim_scale(($1::numeric + $2::numeric) / 100)::text as billed')
    return [{ billed: String((a + b) / 100) }]
  if (sql.includes('round(')) return [{ amount: b ? a / b : 0 }]
  if (sql.includes('trim_scale')) {
    expect(sql.trim()).toMatch(
      /^select\s+trim_scale\(\$1::numeric \+ \$2::numeric\)::text as "currentPeriodCost",\s+trim_scale\(\$3::numeric \+ \$4::numeric\)::text as "currentPeriodCopilotCost"$/
    )
    return [usageCosts(f.add(params[0], params[1]), f.add(params[2], params[3]))]
  }
  expect(sql).toContain('$1::numeric >= cap as exceeded')
  const cap = sql.includes('least(') ? Math.min(b, c + Math.max(0, d - e)) : Math.max(b, c ?? 0)
  return [{ cap, exceeded: f.compare(params[0], cap) }]
}
function store(read: () => Tables, scope: string) {
  return {
    select: (fields?: Record<string, any>) => {
      let table = ''
      let condition: SQL | undefined
      let ordered = false
      let joined = false
      let limit: number | undefined
      const rows = () => {
        if (lifecycle.getStore() && scope === 'global')
          throw new Error('Global DB read while transaction held')
        if (f.failure === 'plans' && table === 'system_billing_tier')
          throw new Error('Plan read failed')
        if (f.failure === 'serialization' && table === 'system_billing_tier') {
          f.failure = ''
          throw new Error('Query failed', {
            cause: Object.assign(new Error('concurrent update'), { code: '40001' }),
          })
        }
        if (f.failure === 'recipients' && table === 'member' && fields?.email) {
          throw new Error('Recipient query failed')
        }
        if (f.failure === 'locale' && table === 'settings') throw new Error('Locale query failed')
        let result = matching(table, condition, read())
        if (table === 'workflow' && fields?.billingOwnerType)
          result = result.map((row) => ({
            ...read().workspace.find((w) => w.id === row.workspaceId),
            ...row,
          }))
        if (ordered) result.sort((a, b) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1))
        if (joined)
          result = result.map((row) => ({
            ...row,
            ...read().user.find((u) => u.id === row.userId),
          }))
        if (fields?.cap) {
          const { sql, params } = compile(fields.cap)
          expect(sql).toContain(
            'greatest("organization"."org_usage_limit", $1::numeric * $2::numeric)'
          )
          const included = Number((Number(params[0]) * Number(params[1])).toFixed(12))
          return result.map((row) => ({
            cap: String(Math.max(Number(row.orgUsageLimit), included)),
          }))
        }
        if (fields?.count instanceof SQL) return [{ count: result.length }]
        if (table === 'document' && fields?.bytes)
          return [{ bytes: result.reduce((sum, row) => sum + row.fileSize, 0) }]
        const total =
          fields?.total && result.reduce((n, row) => n + Number(row.currentPeriodCost), 0)
        const project = (row: Row) =>
          fields
            ? Object.fromEntries(
                Object.entries(fields).map(([k, col]) => [
                  k,
                  k === 'total' ? total : row[camel(col.name)],
                ])
              )
            : row
        return structuredClone(result.slice(0, limit).map(project))
      }
      const query = {
        from: (value: Parameters<typeof getTableName>[0]) => {
          table = getTableName(value)
          return query
        },
        orderBy: (column: { name: string }) => {
          ordered = table === 'subscription' && column.name === 'id'
          return query
        },
        leftJoin: () => query,
        innerJoin: () => {
          joined = true
          return query
        },
        where: (value: SQL) => {
          condition = value
          return query
        },
        limit: (value: number) => {
          limit = value
          return query
        },
        execute: async () => rows(),
        for: async (mode: string, options?: { noWait?: boolean }) => {
          if (table === 'workspace') {
            expect(mode).toBe(fields ? 'key share' : 'update')
            f.events.push(`workspace-${mode}`)
          } else if (table === 'knowledge_base') expect(mode).toBe('share')
          else if (table === 'user') expect(mode).toBe('no key update')
          else if (table === 'organization')
            expect(['update', 'no key update', 'share']).toContain(mode)
          else expect(mode).toBe('update')
          expect(scope).toBe('transaction')
          f.events.push(table === 'subscription' ? 'read-subscription' : 'read-canonical')
          const result = rows()
          if (
            mode === 'no key update' &&
            result.length &&
            f.failure === 'payer-busy' &&
            options?.noWait
          )
            throw new Error('could not obtain lock on payer row')
          if (table === 'subscription' || table === 'idempotency_key')
            await f.afterLock(result[0], options?.noWait)
          return result
        },
        then: (resolve: any, reject: any) => Promise.resolve(rows()).then(resolve, reject),
      }
      return query
    },
    update: (value: Parameters<typeof getTableName>[0]) => ({
      set: (values: Row) => ({
        where: (condition: SQL) => {
          const write = () => {
            const table = getTableName(value)
            const rows = matching(table, condition, read())
            f.writes(scope, table, values)
            if (f.failure === 'missing-flag' && 'billingBlocked' in values) return []
            if (f.failure === 'missing-payment' && values.metadata?.invoicePayments) return []
            if (
              f.failure === 'usage' &&
              ['user_stats', 'organization_billing_ledger'].includes(table)
            ) {
              throw new Error('Usage update failed')
            }
            for (const row of rows) {
              const previous = { ...row }
              for (const [key, value] of Object.entries(values)) {
                if (!(value instanceof SQL)) {
                  row[key] = value
                  continue
                }
                const {
                  sql,
                  params: [arg, fieldName, used],
                } = compile(value)
                const field = [...sql.matchAll(/"(\w+)"/g)].at(-1)?.[1]
                if (key === 'metadata')
                  row[key] = { ...previous.metadata, ...JSON.parse(arg as string) }
                else if (key === 'billedOverageThisPeriod') {
                  expect(sql).toBe(
                    '(select max(amount::numeric) from jsonb_array_elements_text($1::jsonb) as totals(amount))'
                  )
                  row[key] = String(Math.max(...JSON.parse(arg as string)))
                } else if (sql.includes('::jsonb ->')) {
                  expect(sql).toBe(
                    'coalesce(($1::jsonb -> "organization_member_billing_ledger"."user_id" ->> $2::text)::numeric, 0)'
                  )
                  expect(fieldName).toBe(key)
                  row[key] = String(JSON.parse(arg as string)[row.userId]?.[key] ?? 0)
                } else if (sql.includes(' + '))
                  row[key] = Number(previous[key] ?? 0) + Number(arg ?? 1)
                else {
                  const source = previous[camel(field!)]
                  row[key] = sql.startsWith('greatest(0,')
                    ? String(
                        Math.max(
                          0,
                          Number(previous.grantedOnboardingAllowanceUsd) -
                            (arg === undefined
                              ? Number(previous.currentPeriodCost)
                              : Math.min(
                                  Number(arg),
                                  Math.max(0, Number(fieldName) - Number(used))
                                ))
                        )
                      )
                    : source
                }
              }
            }
            return rows
          }
          return {
            returning: async (fields?: { bytes?: SQL }) => {
              const rows = structuredClone(write())
              if (fields?.bytes && ['organization', 'user_stats'].includes(getTableName(value)))
                return rows.map((row) => ({ bytes: row.storageUsedBytes }))
              if (getTableName(value) === 'workspace' && fields?.bytes) {
                const { sql, params } = compile(fields.bytes)
                expect(sql).toContain('sum("workspace_file"."size")')
                expect(sql).toContain('"workspace_file"."workspace_id" = $1')
                expect(sql).toContain('sum("document"."file_size")')
                expect(sql).toContain('"knowledge_base"."workspace_id" = $2')
                expect(sql).toContain('"knowledge_base"."deleted_at" is null')
                expect(sql).toContain('"document"."deleted_at" is null')
                expect(params).toEqual([rows[0].id, rows[0].id])
                rows[0].bytes = read()
                  .workspace_file.filter((file) => file.workspaceId === params[0])
                  .reduce((sum, file) => sum + file.size, 0)
                for (const doc of read().document ?? []) {
                  const base = read().knowledge_base.find((kb) => kb.id === doc.knowledgeBaseId)
                  if (base && base.workspaceId === params[1] && !base.deletedAt && !doc.deletedAt)
                    rows[0].bytes += doc.fileSize
                }
              }
              return rows
            },
            then: (resolve: any, reject: any) =>
              Promise.resolve().then(write).then(resolve, reject),
          }
        },
      }),
    }),
    delete: (table: Parameters<typeof getTableName>[0]) => ({
      where: (filter: SQL) => {
        const name = getTableName(table)
        const tables = read()
        const rows = matching(name, filter, tables)
        tables[name] = tables[name].filter((row) => !rows.includes(row))
        if (name === 'organization')
          tables.member = tables.member.filter(
            (member) => !rows.some((row) => row.id === member.organizationId)
          )
        return { returning: () => rows }
      },
    }),
    insert: (table: Parameters<typeof getTableName>[0]) => {
      const name = getTableName(table)
      if (name === 'knowledge_base_tag_definitions') {
        const insertTag = (row: Row) => {
          const rows = read()[name]
          if (f.failure === 'tag-race' && rows.length < 2) {
            rows.push(rows.length ? { ...row, tagSlot: 'tag3' } : { ...row, displayName: 'other' })
            return []
          }
          rows.push(row)
          return [row]
        }
        return {
          values: (row: Row) => ({
            onConflictDoNothing: () => ({ returning: () => insertTag(row) }),
          }),
        }
      }
      return {
        values: (row: Row) => ({
          then: (resolve: () => void, reject: (error: unknown) => void) => {
            if (name === 'workspace_file') {
              read()[name].push(row)
              return Promise.resolve(f.fileInserted(scope)).then(resolve, reject)
            }
            if (name === 'document') {
              read()[name].push(...(row as Row[]).map((doc) => ({ ...doc, deletedAt: null })))
              return resolve()
            }
            if (name === 'embedding') {
              read()[name].push(...(row as Row[]))
              return resolve()
            }
            if (name === 'idempotency_key') {
              read()[name].push({ ...JSON.parse(JSON.stringify(row)), createdAt: new Date() })
              return resolve()
            }
            expect(name).toBe('pending_execution')
            read()[name].push({
              ...row,
              status: 'pending',
              nextAttemptAt: new Date(0),
              payload: JSON.parse(JSON.stringify(row.payload)),
            })
            resolve()
          },
          onConflictDoNothing: async () => {
            const rows = read()[name]
            if (name === 'idempotency_key') {
              if (rows.some((r) => r.namespace === row.namespace && r.key === row.key)) return
              rows.push({ ...JSON.parse(JSON.stringify(row)), createdAt: new Date() })
              if (f.failure === 'measurement-ack') throw new Error('Lost insert acknowledgement')
              return
            }
            if (name === 'subscription') {
              expect(row.id).toBe(`sub_default_${row.referenceId}`)
              if (!rows.some((sub) => sub.id === row.id)) rows.push(row)
              return
            }
            expect(['organization_billing_ledger', 'organization_member_billing_ledger']).toContain(
              name
            )
            const { organizationId, userId } = row
            if (!rows.some((r) => r.organizationId === organizationId && r.userId === userId))
              rows.push({ ...newLedger(), totalCost: '0', ...row })
          },
        }),
      }
    },
  }
}
export function createBarrier() {
  let release!: () => void
  const promise = new Promise<void>((done) => {
    release = done
  })
  return { promise, release }
}
const lifecycle = new AsyncLocalStorage<boolean>()
async function lifecycleTransaction(
  write: (tx: any) => Promise<unknown>,
  options?: { isolationLevel?: string }
) {
  f.transactionOptions.push(options)
  const previous = f.tail
  const { promise, release } = createBarrier()
  f.tail = promise
  await previous
  const wasHeld = f.held
  f.held = true
  const snapshot = f.tables.subscription
  const draft = structuredClone(f.tables)
  if (f.failure === 'native-insert') Object.freeze(draft.subscription)
  let result
  try {
    result = await lifecycle.run(true, write, {
      ...store(() => draft, 'transaction'),
      tables: draft,
      execute: async (statement: SQL) => {
        const { sql } = compile(statement)
        if (sql.includes('xmin = pg_current_xact_id_if_assigned()::xid')) {
          expect(sql).toContain(
            "metadata->'usageSubscription'->>'stripeSubscriptionId' is not null"
          )
          return draft.subscription.filter(
            (row, i) =>
              row.metadata?.usageSubscription?.stripeSubscriptionId &&
              JSON.stringify(row) !== JSON.stringify(snapshot[i])
          )
        }
        if (!sql.startsWith('select pg_advisory_xact_lock(')) return amounts(statement)
      },
    })
    // A concurrent commit replaced the row targeted by this serializable write.
    if (options?.isolationLevel === 'serializable' && snapshot !== f.tables.subscription)
      throw Object.assign(new Error('concurrent update'), { code: '40001' })
    if (f.failCommit) throw new Error('Commit failed')
    Object.assign(f.tables, draft)
    f.events.push('commit')
  } catch (error) {
    f.events.push('rollback')
    throw error
  } finally {
    f.held = wasHeld
    release()
  }
  return result
}
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: {
    ...store(() => f.tables, 'global'),
    execute: amounts,
    transaction: lifecycleTransaction,
  },
  organizationAdmissionDb: {
    $client: { options: { max: 10 } },
    transaction: async (write: (tx: any) => Promise<unknown>) => {
      let locked = false
      let draft: Tables | undefined
      const read = () => (draft ??= structuredClone(f.tables))
      try {
        const result = await write({
          ...store(read, 'transaction'),
          get tables() {
            return read()
          },
          execute: async (statement: SQL) => {
            const query = compile(statement)
            expect(query.sql).toBe('select pg_try_advisory_xact_lock($1, hashtext($2)) as acquired')
            expect([1910620201, 1910620202]).toContain(query.params[0])
            expect(['user_123', 'org_123']).toContain(query.params[1])
            f.events.push('wait')
            if (f.held && !locked) return [{ acquired: false }]
            if (locked) expect(query.params[0]).toBe(1910620202)
            locked = f.held = true
            f.events.push('lock')
            return [{ acquired: true }]
          },
        })
        if (f.failCommit) throw new Error('Commit failed')
        if (draft) Object.assign(f.tables, draft)
        f.events.push('commit')
        return result
      } finally {
        if (locked) {
          f.held = false
          f.events.push('unlock')
        }
      }
    },
  },
}))
vi.mock('better-auth/adapters/drizzle', async () => {
  const { memoryAdapter } = await import('better-auth/adapters/memory')
  return {
    drizzleAdapter: (store: { tables?: Tables }) => memoryAdapter(store.tables ?? f.tables),
  }
})
vi.mock('@/lib/auth', () => ({
  getSession: f.getSession,
  authorizeUpgradeTier: (...args: Parameters<typeof authorizeUpgradeTier>) =>
    authorizeUpgradeTier(...args),
  auth: { handler: f.native },
  createProfileAuth: (...args: Parameters<typeof createProfileAuth>) => createProfileAuth(...args),
  createOAuthAuth: vi.fn(),
  handleProfileWriteWithAuth: vi.fn(),
  handleBillingWriteWithAuth: (request: Request) => actualWebhook(request),
}))
vi.mock('@/components/emails/render-email', async (original) => ({
  ...(await original<object>()),
  getPlanWelcomeSubject: (name: string) => `${name} activated`,
  renderPlanWelcomeEmail: f.render,
}))
vi.mock('@/lib/email/mailer', () => ({
  sendEmail: f.mail,
  resolveEmailClients: async () => {
    expect(lifecycle.getStore()).toBeUndefined()
    await f.prepareMail()
    return {}
  },
}))
vi.mock('@/lib/email/utils', () => ({ getFromEmailAddress: async () => 'billing@example.test' }))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ error: f.error, info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}))
vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: async () => ({ billingEnabled: f.billingEnabled, stripeConfigured: true }),
  ADMIN_BILLING_UNAVAILABLE_ERROR: 'Unavailable',
  getResolvedBillingSettings: async () => ({
    billingEnabled: f.billingEnabled,
    overageThresholdDollars: f.threshold,
    usageWarningThresholdPercent: 80,
    workflowExecutionChargeUsd: 1,
    functionExecutionChargeUsd: 1,
  }),
  isBillingEnabledForRuntime: async () => f.billingEnabled,
  BILLING_DISABLED_ERROR: 'Disabled',
}))

vi.mock('@/lib/indicators/custom/operations', () => ({
  listCustomIndicatorRuntimeEntries: () => [],
}))
vi.mock('@/app/api/knowledge/utils', () => ({
  checkKnowledgeBaseAccess: async () => ({ hasAccess: true, knowledgeBase: { workspaceId: 'ws' } }),
}))
vi.mock('@/lib/yjs/server/revocation-fence', async (original) => ({
  ...(await original<object>()),
  lockWorkspaceWriteAccess: async () => true,
}))
vi.mock('@/lib/knowledge/documents/document-processor', () => ({
  processDocument: async () => ({
    chunks: [{ text: 'hello', metadata: { startIndex: 0, endIndex: 5 } }],
    metadata: { chunkCount: 1, characterCount: 5, tokenCount: 3 },
  }),
}))
vi.mock('@/lib/mastra/connections', () => ({
  resolveConfiguredModel: async () => ({
    providerId: 'openai',
    modelId: 'text-embedding-3-small',
    apiKey: 'mock',
  }),
}))
vi.mock('@/lib/mastra/pricing', () => ({ calculateNativeCost: async () => ({ total: 29 }) }))
vi.mock('ai', async (original) => ({ ...(await original<object>()), embedMany: f.embed }))

vi.mock('@/lib/trigger/settings', async (original) => ({
  ...(await original<object>()),
  getTriggerExecutionState: async () => ({ mode: 'trigger' }),
}))
vi.mock('@trigger.dev/sdk', async (original) => ({
  ...(await original<object>()),
  tasks: {
    trigger: f.trigger,
    triggerAndWait: (_: string, { pendingExecutionId }: Row) =>
      executePendingExecutionRun({ pendingExecutionId, executionType: 'document' }).then(
        (output) => ({ ok: true, output }),
        (error) => ({ ok: false, error })
      ),
  },
  idempotencyKeys: { create: async (key: string) => key },
  runs: { list: async () => ({ data: [{ isCompleted: false }] }) },
}))
vi.mock('stripe', async (original) => {
  const { default: Stripe } = await original<typeof import('stripe')>()
  return {
    default: class {
      prices = {
        retrieve: async (id: string) => ({
          id,
          product: 'prod_tier',
          active: true,
          recurring: { usage_type: 'licensed' },
        }),
      }
      static webhooks = Stripe.webhooks
      webhooks = { constructEventAsync: f.verify }
      subscriptions = {
        retrieve: f.retrieve,
        list: ({ customer, status, limit }: Row) => {
          const data = f.stripeSubscriptions.filter(
            (sub) =>
              sub.customer === customer && (!status || status === 'all' || sub.status === status)
          )
          return Object.assign(Promise.resolve({ data: data.slice(0, limit) }), {
            [Symbol.asyncIterator]: async function* () {
              yield* data
            },
          })
        },
        update: f.updateSubscription,
      }
      invoices = {
        create: f.invoice,
        list: f.listInvoices,
        update: f.updateInvoice,
        updateLineItem: f.updateLine,
        retrieve: f.retrieveInvoice,
        finalizeInvoice: f.finalize,
      }
      invoiceItems = { create: f.item }
      billingPortal = { sessions: { create: f.portal }, configurations: f.configurations }
      customers = {
        create: f.customerCreate,
        search: f.customerSearch,
        retrieve: f.customerRetrieve,
        update: f.customerUpdate,
      }
      checkout = { sessions: f.sessions }
    },
  }
})
vi.mock('@/lib/env', async (original) => ({
  ...(await original<typeof import('@/lib/env')>()),
  env: {
    ...process.env,
    CRON_SECRET: 'cron_test',
    STRIPE_SECRET_KEY: 'sk_mock',
    STRIPE_WEBHOOK_SECRET: 'whsec_mock',
  },
}))

// Import the actual configured native hook graph outside individual test deadlines.
const {
  auth: configuredAuth,
  authorizeUpgradeTier,
  createOAuthAuth,
  createProfileAuth,
  handleBillingWriteWithAuth: actualWebhook,
} = await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth')
export const stripeObject = (value: Stripe.Event) => value.data.object as Stripe.Subscription
export const stripeEvent = (type: Stripe.Event.Type, object: Row) =>
  ({ id: crypto.randomUUID(), type, data: { object } }) as Stripe.Event
export const event = (customer = 'cus_team', id = 'sub_stripe') =>
  stripeEvent('customer.subscription.created', {
    id,
    customer,
    status: 'active',
    collection_method: 'charge_automatically',
    days_until_due: null,
    cancel_at_period_end: false,
    metadata: { referenceId: ' org_123 ' },
    items: {
      data: [
        {
          id: 'item_tier',
          quantity: 5,
          price: { id: 'price_monthly', recurring: { interval: 'month' } },
          current_period_start: 1_700_000_000,
          current_period_end: 1_702_592_000,
        },
      ],
    },
  })
export function individualContract() {
  addTier('individual', 'price_individual', { usageScope: 'individual' })
  const first = event('cus_team', 'sub_first')
  stripeObject(first).items.data[0].price.id = 'price_individual'
  return first
}
export function updateEvent(created: Stripe.Event) {
  return stripeEvent('customer.subscription.updated', created.data.object)
}
export const deletionEvent = (created: Stripe.Event) =>
  stripeEvent('customer.subscription.deleted', { ...stripeObject(created), status: 'canceled' })

export function expectNoWritesOrMail() {
  expect(f.writes).not.toHaveBeenCalled()
  expect(f.mail).not.toHaveBeenCalled()
}

export const recipients = () => f.mail.mock.calls.map(([message]) => message.to)

export function personal() {
  Object.assign(firstTier(), {
    id: 'tier_personal',
    displayName: 'Personal',
    ownerType: 'user',
    usageScope: 'individual',
    seatMode: 'fixed',
    seatCount: null,
    seatMaximum: null,
  })
  const value = event('cus_personal')
  const sub = stripeObject(value)
  sub.metadata.referenceId = 'user_123'
  sub.items.data[0].quantity = 1
  return value
}
export function authRequest(path: string, body: string, extra?: Record<string, string>) {
  const headers = { 'content-type': 'application/json', ...extra }
  return authPost(
    new Request(`http://localhost:3000/api/auth/${path}`, { method: 'POST', headers, body })
  )
}
export const upgradeBody = (customerType: Owner, seats?: number) => ({
  plan: firstTier().id,
  customerType,
  seats,
  referenceId: customerType === 'user' ? 'user_123' : 'org_123',
  successUrl: '/workspace',
  cancelUrl: '/workspace',
  disableRedirect: true,
})
export async function nativeFixture(userId = 'owner-B') {
  const auth = betterAuth({
    ...configuredAuth.options,
    advanced: {
      ...configuredAuth.options.advanced,
      disableOriginCheck: false,
      disableCSRFCheck: false,
    },
    plugins: [
      ...configuredAuth.options.plugins.map((plugin) =>
        plugin.id === 'organization'
          ? organization({ ...plugin.options, organizationHooks: undefined })
          : plugin
      ),
      testUtils(),
    ],
    secret: (await configuredAuth.$context).secret,
  })
  const { headers } = await (await auth.$context).test.login({ userId })
  f.getSession.mockImplementation((headers?: Headers) =>
    headers ? auth.api.getSession({ headers }) : { user: { id: userId } }
  )
  f.native.mockImplementation((request: Request) => auth.handler(request))
  async function deliver(value: Stripe.Event) {
    if (value.type.startsWith('customer.subscription.')) {
      const sub = stripeObject(value)
      f.currentSubscriptions.set(sub.id, structuredClone(sub))
    }
    const payload = JSON.stringify(value)
    const secret = f.failure === 'signature' ? 'whsec_other' : 'whsec_mock'
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret })
    return authRequest('stripe/webhook', payload, { 'stripe-signature': signature })
  }
  const sessionHeaders = { ...Object.fromEntries(headers), origin: 'http://localhost:3000' }
  const request = (body: Row, extra?: Record<string, string>) =>
    authRequest('subscription/upgrade', JSON.stringify(body), { ...sessionHeaders, ...extra })
  return {
    auth,
    headers,
    request,
    removeTeam: () =>
      deleteTeam(
        new NextRequest('http://localhost:3000/api/organizations/org_123', {
          method: 'DELETE',
          headers,
        }),
        { params: Promise.resolve({ id: 'org_123' }) }
      ),
    success(session: Row) {
      f.sessions.retrieve.mockResolvedValue({ payment_status: 'paid', ...session })
      const url = new URL(f.sessions.create.mock.lastCall![0].success_url)
      url.searchParams.set('checkoutSessionId', 'cs_paid')
      return authGet(new Request(url, { headers }))
    },
    action: (path: string, body: Row) =>
      authRequest(
        `subscription/${path}`,
        JSON.stringify({ returnUrl: '/workspace', disableRedirect: true, ...body }),
        sessionHeaders
      ),
    upgrade: (customerType: Owner, seats?: number, overrides?: Row) =>
      request({ ...upgradeBody(customerType, seats), ...overrides }),
    deliver,
    async expectDelivery(value: Stripe.Event | Stripe.Event[], status = 200) {
      for (const item of Array.isArray(value) ? value : [value])
        expect((await deliver(item)).status).toBe(status)
    },
  }
}
export const usageCosts = (currentPeriodCost: string, currentPeriodCopilotCost: string) => ({
  currentPeriodCost,
  currentPeriodCopilotCost,
})
const newLedger = (cost = '0', copilot = '0') => ({
  ...usageCosts(cost, copilot),
  billingBlocked: false,
  billedOverageThisPeriod: '0',
})
export const invoiceAmounts = () => f.item.mock.calls.map(([item]) => item.amount)

const checkoutResponse = { id: 'checkout_native', url: 'https://checkout.stripe.test/session' }
beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
  vi.clearAllMocks()
  Object.assign(f, f.initialState())
  for (const name of Object.keys(f.tables)) delete f.tables[name]
  Object.assign(f.tables, {
    organization: [{ id: 'org_123', name: 'Team', stripeCustomerId: null, orgUsageLimit: null }],
    user: [
      { id: 'user_123', name: 'Personal owner', email: 'personal@example.test' },
      { id: 'owner-B', name: 'Current owner', email: 'b@example.test' },
      { id: 'member-C', name: 'Current member', email: 'c@example.test' },
      { id: 'departed-A', name: 'Departed owner', email: 'a@example.test' },
    ].map((user) => ({ ...user, stripeCustomerId: null })),
    member: [
      { id: 'mb', organizationId: 'org_123', userId: 'owner-B', role: 'owner' },
      { id: 'mc', organizationId: 'org_123', userId: 'member-C', role: 'member' },
    ],
    settings: ['user_123', 'owner-B', 'member-C'].map((userId) => ({
      userId,
      preferredLocale: 'en',
    })),
    invitation: [],
    subscription: [],
    idempotency_key: [],
    pending_execution: [],
    organization_billing_ledger: [{ organizationId: 'org_123', ...newLedger('12', '2') }],
    organization_member_billing_ledger: [
      { organizationId: 'org_123', userId: 'member-C', ...usageCosts('7', '1') },
    ],
    user_stats: [
      { userId: 'user_123', ...newLedger('3', '1'), grantedOnboardingAllowanceUsd: '10' },
    ],
    system_billing_tier: [
      {
        id: 'tier_team',
        isDefault: false,
        displayName: 'Studio team',
        ownerType: 'organization',
        usageScope: 'pooled',
        status: 'active',
        isPublic: true,
        seatMode: 'adjustable',
        seatCount: 2,
        seatMaximum: 8,
        stripeMonthlyPriceId: 'price_monthly',
        stripeYearlyPriceId: 'price_yearly',
        monthlyPriceUsd: '49',
        yearlyPriceUsd: null,
        stripeProductId: null,
        includedUsageLimitUsd: '10',
      },
    ],
  })
  f.getSession.mockResolvedValue({ user: { id: 'owner-B' } })
  f.retrieve.mockReset().mockImplementation(async (id: string) => {
    const current = f.currentSubscriptions.get(id)
    if (!current) throw new Error(`Unconfigured provider subscription: ${id}`)
    return current
  })
  f.verify.mockImplementation(Stripe.webhooks.constructEventAsync.bind(Stripe.webhooks))
  f.render.mockReset().mockImplementation(async ({ planName }) => planName)
  f.invoice.mockReset().mockImplementation(async () => ({
    id: `in_${f.invoice.mock.calls.length}`,
    status: 'draft',
    lines: { data: [] },
  }))
  f.item.mockReset().mockResolvedValue({})
  f.listInvoices.mockReset().mockReturnValue([])
  f.updateInvoice.mockReset().mockResolvedValue({})
  f.retrieveInvoice
    .mockReset()
    .mockImplementation(async (id: string) => ({ id, status: 'draft', lines: { data: [] } }))
  f.finalize.mockReset().mockResolvedValue({ status: 'open' })
  f.updateSubscription.mockReset().mockResolvedValue({})
  f.configurations.list.mockReturnValue([
    {
      id: 'default',
      is_default: true,
      features: {
        subscription_update: { enabled: true },
        payment_method_update: { enabled: true },
      },
    },
  ])
  f.configurations.create.mockResolvedValue({ id: 'management' })
  f.portal.mockResolvedValue({ url: 'https://billing.example/portal' })
  f.mail.mockImplementation(async ({ emailType }) => {
    if (emailType === 'transactional') {
      f.events.push('payment notice')
      return { success: f.failure !== 'transport', message: 'Mail rejected' }
    }
    const committed = f.tables.subscription.some(
      (row) => row.metadata?.initializedStripeSubscriptionId
    )
    f.events.push(lifecycle.getStore() || !committed ? 'premature' : 'send')
    return { success: f.failure !== 'transport' }
  })
  f.customerSearch.mockReset().mockResolvedValue({ data: [] })
  f.customerCreate.mockImplementation(async ({ metadata }: Row) => {
    return { id: metadata.customerType === 'organization' ? 'cus_team' : 'cus_personal', metadata }
  })
  f.customerRetrieve.mockReset().mockImplementation(async (id: string) => ({ id, deleted: false }))
  f.customerUpdate.mockResolvedValue({ id: 'cus_team' })
  f.sessions.create.mockReset().mockResolvedValue(checkoutResponse)
  f.sessions.list.mockReset().mockReturnValue([])
  f.sessions.expire.mockReset().mockResolvedValue({ id: 'cs_A', status: 'expired' })
})

afterEach(() => vi.unstubAllEnvs())

export async function creation(owner: Owner) {
  const value = owner === 'user' ? personal() : event()
  f.tables.user[0].stripeCustomerId = 'cus_personal'
  f.tables.organization[0].stripeCustomerId = 'cus_team'
  const native = await nativeFixture(owner === 'user' ? 'user_123' : 'owner-B')
  return { native, value, sub: stripeObject(value) }
}

export function expectNativeSubscription(owner: Owner, sub: Stripe.Subscription) {
  const item = sub.items.data[0]
  expect(f.tables.subscription).toHaveLength(1)
  expect(contract()).toMatchObject({
    referenceType: owner,
    referenceId: owner === 'user' ? 'user_123' : 'org_123',
    billingTierId: owner === 'user' ? 'tier_personal' : 'tier_team',
    stripeCustomerId: sub.customer,
    stripeSubscriptionId: sub.id,
    status: sub.status,
    seats: item.quantity,
    periodEnd: new Date(item.current_period_end * 1000),
  })
  expect(contract().metadata?.initializedStripeSubscriptionId).toBe(
    sub.status === 'active' || sub.status === 'trialing' ? sub.id : undefined
  )
}

export const owners = ['user', 'organization'] as const
export const welcomeRecipients = (owner: Owner) =>
  owner === 'user' ? ['personal@example.test'] : ['b@example.test', 'c@example.test']
export type Owner = (typeof owners)[number]
export const ledgerTable = (owner: Owner) =>
  owner === 'user' ? 'user_stats' : 'organization_billing_ledger'
export const firstTier = () => f.tables.system_billing_tier[0]
export function addTier(id: string, stripeMonthlyPriceId: string | null, values: Row) {
  const tier = { ...firstTier(), id, stripeMonthlyPriceId, stripeYearlyPriceId: null, ...values }
  f.tables.system_billing_tier.push(tier)
  return tier
}
export const contract = () => f.tables.subscription[0]
export const ledger = (owner: Owner) => f.tables[ledgerTable(owner)][0]
export function expectPersonalBalance(cost: string, grant: string | number) {
  expect(ledger('user').currentPeriodCost).toBe(cost)
  expect(ledger('user').grantedOnboardingAllowanceUsd).toBe(grant)
}
export const personalContext = () => resolveWorkspaceBillingContext({ actorUserId: 'user_123' })
export function personalSubscription(tier: Row, values: Row) {
  const row: Row = {
    referenceId: 'user_123',
    referenceType: 'user',
    billingTierId: tier.id,
    plan: tier.id,
    ...values,
  }
  row.metadata = { usageSubscription: { ...row, metadata: null, tier: structuredClone(tier) } }
  return row
}

export function personalPurchase(payg: boolean) {
  const created = personal()
  const tier = payg ? firstTier() : { ...firstTier(), id: 'tier_default' }
  if (!payg) {
    firstTier().yearlyPriceUsd = '490'
    Object.assign(tier, { stripeMonthlyPriceId: null, stripeYearlyPriceId: null })
    f.tables.system_billing_tier.push(tier)
  }
  Object.assign(tier, {
    isDefault: true,
    monthlyPriceUsd: '0',
    yearlyPriceUsd: '0',
    includedUsageLimitUsd: '0',
  })
  const row = personalSubscription(tier, {
    id: 'sub_default_user_123',
    status: 'active',
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    periodStart: new Date('2023-01-01'),
  })
  row.metadata.source = 'default-tier'
  f.tables.subscription.push(row)
  return created
}

export function completion(sub: Stripe.Subscription) {
  const params = f.sessions.create.mock.lastCall![0]
  sub.metadata = params.subscription_data.metadata
  sub.items.data[0].quantity = params.line_items[0].quantity
  f.currentSubscriptions.set(sub.id, sub)
  return stripeEvent('checkout.session.completed', {
    mode: 'subscription',
    customer: sub.customer,
    subscription: sub.id,
    client_reference_id: params.client_reference_id,
    metadata: { ...params.metadata },
  })
}

export async function checkoutFixture(owner: Owner = 'user', payg = true) {
  const user = owner === 'user'
  const created = user ? personalPurchase(payg) : event()
  const native = await nativeFixture(user ? 'user_123' : 'owner-B')
  expect((await native.upgrade(owner, user ? 1 : 5)).status).toBe(200)
  const sub = stripeObject(created)
  const completed = completion(sub)
  const session = completed.data.object as Stripe.Checkout.Session
  return { native, created, sub, completed, session }
}

export const scopes = ['user', 'pooled', 'individual'] as const
export async function paidContract(scope: (typeof scopes)[number] = 'pooled') {
  const team = scope !== 'user'
  const owner = team ? 'organization' : 'user'
  const purchase = await creation(owner)
  if (team) firstTier().usageScope = scope
  await purchase.native.expectDelivery(purchase.value)
  if (team) {
    const billingOwner = { billingOwnerType: 'organization', billingOwnerOrganizationId: 'org_123' }
    f.tables.workspace = [{ id: 'ws', ownerId: 'owner-B', ...billingOwner }]
  }
  const userId = team ? 'member-C' : 'user_123'
  const admit = (actorUserId = userId) =>
    resolveWorkspaceBillingContext({ actorUserId, workspaceId: team ? 'ws' : null })
  type Context = Awaited<ReturnType<typeof admit>>
  const charge = (billingContext: Context, cost: number, isCopilotCharge = false) => {
    const userId = billingContext.billingUserId
    return accrueUserUsageCost({ userId, billingContext, cost, isCopilotCharge, reason: 'usage' })
  }
  const balances = () => [
    ledger(owner),
    ...(scope === 'individual' ? f.tables.organization_member_billing_ledger : []),
  ]
  const limits = (billingContext: Context) => checkServerSideUsageLimits({ userId, billingContext })
  return { ...purchase, userId, admit, balances, charge, limits }
}

type FunctionRequest = Parameters<typeof executeFunctionRequest>[0]
export function runTimedFunction(
  seconds: number,
  request: Pick<FunctionRequest, 'userId'> & Partial<FunctionRequest>,
  during?: () => void | Promise<void>
) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.mocked(fetch).mockImplementationOnce(async () => {
    await during?.()
    vi.setSystemTime(Date.now() + seconds * 1000)
    return new Response()
  })
  return executeFunctionRequest({
    workspaceId: 'ws',
    code: 'await fetch("https://example.com/"); return 42',
    ...request,
  }).finally(() => vi.useRealTimers())
}

export { configuredAuth, createOAuthAuth, f }
