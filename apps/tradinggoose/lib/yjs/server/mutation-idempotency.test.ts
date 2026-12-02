import { beforeEach, expect, it, vi } from 'vitest'

const database = vi.hoisted(() => {
  type Transaction = { record?: unknown; wrote: boolean; done: Promise<void> }
  const state: { record?: unknown; owner?: Transaction } = {}
  const blocked = vi.fn()
  const read = vi.fn()
  const commit = vi.fn()
  const makeStore = (transaction?: Transaction) => {
    let pending: Record<string, unknown> | undefined
    const lock = async () => {
      while (state.owner && state.owner !== transaction) {
        blocked()
        await state.owner.done
      }
      if (transaction) state.owner = transaction
    }
    const store: Record<string, any> = { execute: vi.fn() }
    for (const method of ['select', 'from', 'where', 'insert', 'update'])
      store[method] = () => store
    store.values = (value: Record<string, unknown>) => {
      pending = value
      return store
    }
    store.set = (value: Record<string, unknown>) => {
      if (transaction) {
        transaction.record = value.result
        transaction.wrote = true
      } else state.record = value.result
      return store
    }
    const rows = async () => {
      await read()
      const record = transaction?.wrote ? transaction.record : state.record
      return record === undefined ? [] : [{ result: record }]
    }
    store.limit = rows
    store.returning = async () => {
      await lock()
      if (state.record !== undefined) return []
      store.set({ result: pending?.result })
      return [{ key: pending?.key }]
    }
    store.onConflictDoNothing = () => ({ returning: store.returning })
    store.onConflictDoUpdate = async ({ set }: { set: { result: { fingerprint: string } } }) => {
      await lock()
      const existing = state.record as { fingerprint: string; result?: string } | undefined
      if (!existing || (existing.fingerprint === set.result.fingerprint && !('result' in existing)))
        store.set(set)
    }
    return store
  }
  const store = makeStore()
  store.transaction = vi.fn(async (use: (tx: Record<string, any>) => Promise<unknown>) => {
    let finish!: () => void
    const transaction: Transaction = {
      wrote: false,
      done: new Promise<void>((resolve) => (finish = resolve)),
    }
    try {
      const result = await use(makeStore(transaction))
      if (transaction.wrote) state.record = transaction.record
      await commit()
      return result
    } finally {
      if (state.owner === transaction) state.owner = undefined
      finish()
    }
  })
  return { state, store, blocked, read, commit }
})

vi.mock('@tradinggoose/db', () => ({ db: database.store }))

import {
  beginRealtimeMutationTransaction,
  createRealtimeMutation,
  inspectRealtimeMutation,
  settleRealtimeMutation,
} from './mutation-idempotency'

beforeEach(() => {
  database.state.record = undefined
  database.blocked.mockClear()
  database.read.mockReset()
  database.commit.mockReset()
})

const staleFailure = JSON.stringify({
  success: false,
  response: {
    status: 409,
    body: {
      code: 'stale_server_tool_review',
      error: 'This reviewed edit is stale.',
      hint: 'Read the current target and prepare the edit again.',
      retryable: true,
    },
  },
})

const mutation = (body: unknown = {}, suffix = '1') =>
  createRealtimeMutation({
    requestId: `00000000-0000-4000-8000-00000000000${suffix}`,
    deadline: String(Date.now() + 40_000),
    method: 'POST',
    pathname: '/internal/yjs/entities/watchlist-1/apply-state',
    actorUserId: 'user-1',
    body,
  })

const begin = (
  request: ReturnType<typeof mutation>,
  serializeResult: (result: any) => string = () => 'null'
) =>
  beginRealtimeMutationTransaction(database.store as never, { ...request, serializeResult }, 30_000)

it('reads the saved result after expiry and rejects conflicting or incomplete receipts', async () => {
  const result = '{"headers":{"Authorization":"[redacted]"}}'
  const claimed = mutation({ fields: { headers: { Authorization: 'secret-token' } } })
  const complete = await begin(claimed, () => result)
  await complete({})

  const recorded = { fingerprint: claimed.fingerprint, result }
  expect(database.state.record).toEqual(recorded)
  expect(JSON.stringify(recorded)).not.toContain('secret-token')
  await expect(inspectRealtimeMutation(claimed)).resolves.toBe(result)
  database.state.record = { fingerprint: claimed.fingerprint }
  await expect(inspectRealtimeMutation(claimed)).rejects.toMatchObject({ status: 500 })
  database.state.record = recorded
  await expect(begin(claimed, () => result)).rejects.toMatchObject({ status: 425 })
  await expect(inspectRealtimeMutation(mutation({ fields: {} }))).rejects.toMatchObject({
    status: 409,
  })

  claimed.deadlineAt = 1
  await expect(inspectRealtimeMutation(claimed)).resolves.toBe(result)
  database.state.record = undefined
  const expired = { ...mutation({}, '2'), deadlineAt: 1 }
  await expect(inspectRealtimeMutation(expired)).rejects.toMatchObject({ status: 408 })
})

it.each(['commit', 'rollback'] as const)(
  'waits for the original transaction to %s before confirming its outcome',
  async (outcome) => {
    const request = mutation()
    const success = JSON.stringify({ success: true })
    const refusal = JSON.stringify({ success: false })
    let entered!: () => void
    const admitted = new Promise<void>((resolve) => (entered = resolve))
    let finish!: () => void
    const held = new Promise<void>((resolve) => (finish = resolve))
    const writes = vi.fn()
    const original = database.store
      .transaction(async (tx: never) => {
        const complete = await beginRealtimeMutationTransaction(
          tx,
          { ...request, serializeResult: () => success },
          30_000
        )
        entered()
        await held
        if (outcome === 'rollback') throw new Error('Writer rolled back')
        writes()
        return complete(undefined)
      })
      .then(
        () => 'commit',
        () => 'rollback'
      )
    await admitted
    const confirmed = vi.fn()
    const settlement = settleRealtimeMutation(request, refusal).then(confirmed, (error) => error)
    try {
      await vi.waitFor(() => expect(database.blocked).toHaveBeenCalled())
      expect(database.state.record).toBeUndefined()
      expect(confirmed).not.toHaveBeenCalled()
      finish()
      expect(await original).toBe(outcome)
      await settlement
      const result = outcome === 'commit' ? success : refusal
      expect(confirmed).toHaveBeenCalledExactlyOnceWith(result)
      expect(writes).toHaveBeenCalledTimes(outcome === 'commit' ? 1 : 0)
      await expect(inspectRealtimeMutation(request)).resolves.toBe(result)
      await expect(begin(request)).rejects.toMatchObject({ status: 425 })
    } finally {
      finish()
      await Promise.all([original, settlement])
    }
  }
)

it('waits for confirmation commit and fences an original that has not been admitted', async () => {
  const request = mutation()
  const refusal = JSON.stringify({ success: false })
  let finish!: () => void
  const commit = new Promise<void>((resolve) => (finish = resolve))
  database.commit.mockReturnValueOnce(commit)
  const confirmed = vi.fn()
  const settlement = settleRealtimeMutation(request, refusal).then(confirmed)
  try {
    await vi.waitFor(() => expect(database.commit).toHaveBeenCalledOnce())
    expect(confirmed).not.toHaveBeenCalled()
    finish()
    await settlement
    expect(confirmed).toHaveBeenCalledExactlyOnceWith(refusal)
    await expect(begin(request)).rejects.toMatchObject({ status: 425 })
  } finally {
    finish()
    await settlement
  }
})

it.each([
  ['actor', { actorUserId: 'other-user' }],
  ['path', { pathname: '/internal/yjs/entities/other/apply-state' }],
  ['body', { body: { changed: true } }],
  ['deadline', { deadline: '1' }],
])('rejects confirmation with a different %s', async (_label, changed) => {
  const request = mutation()
  const success = JSON.stringify({ success: true })
  database.state.record = { fingerprint: request.fingerprint, result: success }
  const conflicting = createRealtimeMutation({
    requestId: request.requestId,
    deadline: String(request.deadlineAt),
    method: 'POST',
    pathname: '/internal/yjs/entities/watchlist-1/apply-state',
    actorUserId: 'user-1',
    body: {},
    ...changed,
  })
  await expect(settleRealtimeMutation(conflicting, 'null')).rejects.toMatchObject({ status: 409 })
  expect(database.state.record).toEqual({
    fingerprint: request.fingerprint,
    result: success,
  })
})

it.each(['missing', 'incomplete'] as const)(
  'rejects a %s read after the insert',
  async (outcome) => {
    const request = mutation()
    database.state.record = { fingerprint: request.fingerprint, result: 'null' }
    database.read.mockImplementationOnce(() => {
      database.state.record =
        outcome === 'missing' ? undefined : { fingerprint: request.fingerprint }
    })
    await expect(settleRealtimeMutation(request, 'null')).rejects.toMatchObject({ status: 500 })
  }
)

it.each(['read', 'commit'] as const)('keeps a failed confirmation %s retryable', async (stage) => {
  const request = mutation()
  const refusal = JSON.stringify({ success: false })
  const error = new Error(`${stage} response lost`)
  database[stage].mockRejectedValueOnce(error)
  await expect(settleRealtimeMutation(request, refusal)).rejects.toBe(error)
  await expect(settleRealtimeMutation(request, refusal)).resolves.toBe(refusal)
})

it('preserves the first structured refusal across retries', async () => {
  const request = mutation()
  await expect(settleRealtimeMutation(request, staleFailure)).resolves.toBe(staleFailure)
  await expect(settleRealtimeMutation(request, '{"success":false}')).resolves.toBe(staleFailure)
  await expect(begin(request)).rejects.toMatchObject({ status: 425 })
})

it.each(['commit', 'rollback'] as const)(
  'settles a crashed writer after %s without its handler',
  async (outcome) => {
    const request = mutation()
    const saved = JSON.stringify({ success: true })
    const refused = JSON.stringify({ success: false })
    const writing = database.store.transaction(async (tx: never) => {
      const record = await beginRealtimeMutationTransaction(
        tx,
        { ...request, serializeResult: () => saved },
        30_000
      )
      await record(undefined)
      if (outcome === 'rollback') throw new Error('disconnected before commit')
    })
    if (outcome === 'commit') await writing
    else await expect(writing).rejects.toThrow('disconnected before commit')
    await expect(settleRealtimeMutation(request, refused)).resolves.toBe(
      outcome === 'commit' ? saved : refused
    )
  }
)

it.each([true, false])(
  'settles the matching interrupted claim (saved result: %s)',
  async (saved) => {
    const request = mutation()
    const receipt = JSON.stringify({ success: true })
    const refused = JSON.stringify({ success: false })
    database.state.record = {
      fingerprint: request.fingerprint,
      claimId: 'interrupted',
      ...(saved ? { result: receipt } : {}),
    }
    await expect(settleRealtimeMutation(request, refused)).resolves.toBe(saved ? receipt : refused)
    await expect(begin(request)).rejects.toMatchObject({ status: 425 })
  }
)
