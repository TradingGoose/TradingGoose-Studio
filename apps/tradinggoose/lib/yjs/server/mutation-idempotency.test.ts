import { beforeEach, expect, it, vi } from 'vitest'

const database = vi.hoisted(() => {
  type Transaction = { record?: unknown; wrote: boolean; done: Promise<void> }
  const state: { record?: unknown; pending?: Record<string, unknown>; owner?: Transaction } = {}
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
      state.pending = pending = value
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
    store.limit = () => ({
      then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
        rows().then(resolve, reject),
      for: async () => {
        await lock()
        return rows()
      },
    })
    store.returning = async () => {
      await lock()
      if (state.record !== undefined) return []
      store.set({ result: pending?.result })
      return [{ key: pending?.key }]
    }
    store.onConflictDoNothing = () => ({
      returning: store.returning,
      then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
        store.returning().then(resolve, reject),
    })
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
  claimRealtimeMutation,
  completeRealtimeMutation,
  createRealtimeMutation,
  inspectRealtimeMutation,
  settleRealtimeMutation,
} from './mutation-idempotency'

beforeEach(() => {
  database.state.record = undefined
  database.state.pending = undefined
  database.blocked.mockClear()
  database.read.mockReset()
  database.commit.mockReset()
})

const claimId = 'invocation-1'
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

async function execute(
  request: ReturnType<typeof mutation>,
  write: () => Promise<unknown> = async () => undefined
) {
  await claimRealtimeMutation(request, claimId)
  try {
    const before = database.state.record
    try {
      const complete = await begin(request)
      return await complete(await write())
    } catch (error) {
      database.state.record = before
      throw error
    }
  } finally {
    await completeRealtimeMutation(request, claimId)
  }
}

it('reconciles committed, expired, conflicting, and rolled-back realtime mutations', async () => {
  const result = '{"headers":{"Authorization":"[redacted]"}}'
  const claimed = mutation({ fields: { headers: { Authorization: 'secret-token' } } })
  await claimRealtimeMutation(claimed, claimId)
  const complete = await begin(claimed, () => result)
  await complete({})

  await expect(inspectRealtimeMutation(claimed)).rejects.toMatchObject({ status: 425 })
  await completeRealtimeMutation(claimed, claimId, staleFailure)
  const recorded = { fingerprint: claimed.fingerprint, claimId, result, completed: true }
  expect(database.state.record).toEqual(recorded)
  expect(JSON.stringify(recorded)).not.toContain('secret-token')
  await expect(inspectRealtimeMutation(claimed)).resolves.toBe(result)
  database.state.record = { fingerprint: claimed.fingerprint, completed: true }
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

  const request = mutation()
  await expect(
    execute(request, async () => {
      throw new Error('write failed')
    })
  ).rejects.toThrow('write failed')
  await expect(execute(request)).rejects.toMatchObject({ status: 425 })
  database.state.record = undefined
  await expect(execute(mutation({}, '2'))).resolves.toBeUndefined()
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
    await claimRealtimeMutation(request, claimId)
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
      expect(database.state.record).toEqual({ fingerprint: request.fingerprint, claimId })
      expect(confirmed).not.toHaveBeenCalled()
      expect(writes).not.toHaveBeenCalled()
      finish()
      expect(await original).toBe(outcome)
      expect(await settlement).toMatchObject({ status: 425 })
      expect(confirmed).not.toHaveBeenCalled()
      await expect(inspectRealtimeMutation(request)).rejects.toMatchObject({ status: 425 })
      await completeRealtimeMutation(request, claimId)
      await expect(settleRealtimeMutation(request, refusal)).resolves.toBe(
        outcome === 'commit' ? success : refusal
      )
      expect(writes).toHaveBeenCalledTimes(outcome === 'commit' ? 1 : 0)
      await expect(
        database.store.transaction(async (tx: never) => {
          await beginRealtimeMutationTransaction(tx, request, 30_000)
          writes()
        })
      ).rejects.toMatchObject({ status: 425 })
      expect(writes).toHaveBeenCalledTimes(outcome === 'commit' ? 1 : 0)
      request.deadlineAt = 1
      await expect(settleRealtimeMutation(request, refusal)).resolves.toBe(
        outcome === 'commit' ? success : refusal
      )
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
  database.state.record = { fingerprint: request.fingerprint, result: success, completed: true }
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
  await expect(completeRealtimeMutation(conflicting, claimId)).resolves.toBeUndefined()
  expect(database.state.record).toEqual({
    fingerprint: request.fingerprint,
    result: success,
    completed: true,
  })
})

it.each(['missing', 'incomplete'] as const)('does not confirm a %s receipt', async (outcome) => {
  const request = mutation()
  database.state.record = { fingerprint: request.fingerprint, result: 'null', completed: true }
  database.read.mockImplementationOnce(() => {
    database.state.record =
      outcome === 'missing' ? undefined : { fingerprint: request.fingerprint, completed: true }
  })
  await expect(settleRealtimeMutation(request, 'null')).rejects.toMatchObject({ status: 500 })
})

it.each(['read', 'commit'] as const)('keeps a failed confirmation %s retryable', async (stage) => {
  const request = mutation()
  const refusal = JSON.stringify({ success: false })
  const error = new Error(`${stage} response lost`)
  database[stage].mockRejectedValueOnce(error)
  await expect(settleRealtimeMutation(request, refusal)).rejects.toBe(error)
  await expect(settleRealtimeMutation(request, refusal)).resolves.toBe(refusal)
})

it('keeps an admitted pre-claim operation pending after expiry and rejects duplicate admission', async () => {
  const request = mutation()
  await claimRealtimeMutation(request, claimId)
  await expect(claimRealtimeMutation(request, claimId)).rejects.toMatchObject({ status: 425 })
  request.deadlineAt = 1
  await expect(settleRealtimeMutation(request, '{"success":false}')).rejects.toMatchObject({
    status: 425,
  })
  expect(database.state.record).toEqual({ fingerprint: request.fingerprint, claimId })
  await completeRealtimeMutation(request, claimId)
  await expect(settleRealtimeMutation(request, '{"success":false}')).resolves.toBe(
    '{"success":false}'
  )
})

it.each([
  ['read', true],
  ['commit', true],
  ['read', false],
  ['commit', false],
] as const)(
  'retries an uncertain %s acknowledgement with committed result %s',
  async (stage, committed) => {
    const request = mutation()
    await claimRealtimeMutation(request, claimId)
    if (committed) {
      const finish = await begin(request, () => 'null')
      await finish(undefined)
    }
    database[stage].mockRejectedValueOnce(new Error('Acknowledgement lost'))
    await expect(completeRealtimeMutation(request, claimId, staleFailure)).rejects.toThrow(
      'Acknowledgement lost'
    )
    await completeRealtimeMutation(request, claimId, staleFailure)
    await expect(inspectRealtimeMutation(request)).resolves.toBe(committed ? 'null' : staleFailure)
  }
)

it.each([true, false])(
  'preserves the first failed response with existing admission %s',
  async (admitted) => {
    const request = mutation()
    if (admitted) await claimRealtimeMutation(request, claimId)
    await completeRealtimeMutation(request, claimId, staleFailure)
    await expect(inspectRealtimeMutation(request)).resolves.toBe(staleFailure)
    await expect(settleRealtimeMutation(request, '{"success":false}')).resolves.toBe(staleFailure)
    await completeRealtimeMutation(request, claimId, '{"success":false}')
    expect(database.state.record).toEqual({
      fingerprint: request.fingerprint,
      claimId,
      result: staleFailure,
      completed: true,
    })
    await expect(begin(request)).rejects.toMatchObject({ status: 425 })
  }
)

it('fences a writer that was not admitted before completing its own refused admission', async () => {
  const request = mutation()
  await expect(begin(request)).rejects.toMatchObject({ status: 409 })
  expect(database.state.record).toBeUndefined()
  database.state.record = { fingerprint: request.fingerprint }
  await expect(begin(request)).rejects.toMatchObject({ status: 409 })
  database.state.record = undefined
  await completeRealtimeMutation(request, claimId)
  await expect(inspectRealtimeMutation(request)).resolves.toBe('{"success":false}')
  await expect(claimRealtimeMutation(request, claimId)).rejects.toMatchObject({ status: 425 })
  await expect(begin(request)).rejects.toMatchObject({ status: 425 })
})

it('completes a lost admission acknowledgement without starting or replaying the operation', async () => {
  const request = mutation()
  const returning = database.store.returning
  const lost = vi.spyOn(database.store, 'returning').mockImplementationOnce(async () => {
    await returning()
    throw new Error('Admission acknowledgement lost')
  })
  try {
    await expect(claimRealtimeMutation(request, claimId)).rejects.toThrow(
      'Admission acknowledgement lost'
    )
    await expect(settleRealtimeMutation(request, '{"success":false}')).rejects.toMatchObject({
      status: 425,
    })
    await completeRealtimeMutation(request, claimId)
    expect(database.state.record).toEqual({
      fingerprint: request.fingerprint,
      claimId,
      result: '{"success":false}',
      completed: true,
    })
    await expect(settleRealtimeMutation(request, '{"success":false}')).resolves.toBe(
      '{"success":false}'
    )
    await expect(begin(request)).rejects.toMatchObject({ status: 425 })
    await expect(claimRealtimeMutation(request, 'replay')).rejects.toMatchObject({ status: 425 })
  } finally {
    lost.mockRestore()
  }
})

it.each(['before write', 'after commit'] as const)(
  'does not complete a duplicate caller’s active claim %s',
  async (stage) => {
    const request = mutation()
    await claimRealtimeMutation(request, claimId)
    if (stage === 'after commit') {
      const finish = await begin(request, () => '{"success":true}')
      await finish(undefined)
    }
    const before = structuredClone(database.state.record)
    await expect(claimRealtimeMutation(request, 'duplicate')).rejects.toMatchObject({ status: 425 })
    await completeRealtimeMutation(request, 'duplicate', staleFailure)
    expect(database.state.record).toEqual(before)
    await expect(inspectRealtimeMutation(request)).rejects.toMatchObject({ status: 425 })
    await completeRealtimeMutation(request, claimId)
    await expect(inspectRealtimeMutation(request)).resolves.toBe(
      stage === 'after commit' ? '{"success":true}' : '{"success":false}'
    )
    await completeRealtimeMutation(request, 'fresh-replay')
    expect(database.state.record).toMatchObject({ claimId, completed: true })
  }
)

it.each(['commit', 'rollback'] as const)(
  'waits for a delayed admission to %s after its acknowledgement was lost',
  async (outcome) => {
    const request = mutation()
    let entered!: () => void
    const admitted = new Promise<void>((resolve) => (entered = resolve))
    let finish!: () => void
    const held = new Promise<void>((resolve) => (finish = resolve))
    let original: Promise<unknown> | undefined
    const lost = vi.spyOn(database.store, 'returning').mockImplementationOnce(async () => {
      original = database.store
        .transaction(async (tx: Record<string, any>) => {
          await tx.insert().values(database.state.pending).onConflictDoNothing()
          entered()
          await held
          if (outcome === 'rollback') throw new Error('Admission rolled back')
        })
        .catch((error: unknown) => error)
      await admitted
      throw new Error('Admission acknowledgement lost')
    })
    const completed = vi.fn()
    let completion: Promise<unknown> | undefined
    try {
      await expect(claimRealtimeMutation(request, claimId)).rejects.toThrow(
        'Admission acknowledgement lost'
      )
      completion = completeRealtimeMutation(request, claimId).then(completed)
      await vi.waitFor(() => expect(database.blocked).toHaveBeenCalled())
      expect(database.state.record).toBeUndefined()
      expect(completed).not.toHaveBeenCalled()
      finish()
      await original
      await completion
      expect(completed).toHaveBeenCalledOnce()
      await expect(settleRealtimeMutation(request, '{"success":false}')).resolves.toBe(
        '{"success":false}'
      )
      expect(database.state.record).toMatchObject({ claimId, completed: true })
      await expect(begin(request)).rejects.toMatchObject({ status: 425 })
      await expect(claimRealtimeMutation(request, 'late')).rejects.toMatchObject({ status: 425 })
    } finally {
      finish()
      await original
      await completion
      lost.mockRestore()
    }
  }
)
