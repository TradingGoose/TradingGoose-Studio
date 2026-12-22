/** @vitest-environment jsdom */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useWorkspaceFilesManager } from './use-workspace-files'

vi.mock('next-intl', () => {
  const translate = (key: string) => key
  return { useTranslations: () => translate }
})
vi.mock('@/lib/logs/console/logger', () => ({ createLogger: () => ({ error: vi.fn() }) }))

const personal = { type: 'user', userId: 'alice' }
const team = { type: 'organization', organizationId: 'alice' }
const workspace = (billingOwner: object, updatedAt = '2026-01-01') => ({
  workspace: { id: 'A', billingOwner, updatedAt },
})
const list = (...ids: string[]) => ({
  success: true,
  files: ids.map((id) => ({ id, workspaceId: 'A', size: 1 })),
})
const meter = (usedBytes: number) => ({
  success: true,
  storage: { usedBytes, limitBytes: 100, percentUsed: usedBytes },
  tier: { displayName: `Plan ${usedBytes}`, isPaid: true },
})
const denied = { success: false, error: 'Denied' }
const failed = { success: false, error: 'Unavailable' }
const identity = vi.fn()
const usage = vi.fn()
const files = vi.fn()
const remove = vi.fn()
const post = vi.fn()

function defer(request: typeof usage) {
  let resolve!: (body: unknown) => void
  const result = new Promise((done) => {
    resolve = done
  })
  request.mockReturnValueOnce(result)
  return (body: unknown) => act(async () => resolve(body))
}

let root: Root
let state: ReturnType<typeof useWorkspaceFilesManager>
function Probe({ id }: { id: string }) {
  state = useWorkspaceFilesManager(id)
  return null
}

const render = (id = 'A') => act(async () => root.render(<Probe id={id} />))
const upload = () =>
  act(async () => {
    void state.uploadFiles([new File(['x'], 'new.txt')])
  })
const deleteFirst = () =>
  act(async () => {
    void state.deleteFile(state.files[0])
  })
const refresh = () =>
  act(async () => {
    const detail = { workspaceIds: ['A'] }
    window.dispatchEvent(new CustomEvent('workspace-authority-changed', { detail }))
  })

function check(ids: string[], bytes: number | null) {
  expect(state.files.map((file) => file.id)).toEqual(ids)
  expect(state.storageInfo).toEqual(bytes === null ? null : meter(bytes).storage)
  expect(state.isPaidTier).toBe(bytes !== null)
  if (bytes !== null) expect(state.tierDisplayName).toBe(meter(bytes).tier.displayName)
  expect(state).toMatchObject({ loading: false, storageLoading: false, deletingFileId: null })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.createElement('div'))
  identity.mockReset().mockReturnValue(workspace(personal))
  usage.mockReset().mockReturnValue(meter(40))
  files.mockReset().mockReturnValue(list('a', 'b'))
  remove.mockReset().mockReturnValue({ success: true })
  post.mockReset().mockReturnValue({ success: true })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      let body
      if (url === '/api/workspaces/A') body = await identity(init?.cache)
      else if (url === '/api/users/me/usage-limits?workspaceId=A') body = await usage()
      else if (url === '/api/workspaces/A/files') {
        body = init?.method === 'POST' ? await post() : await files()
      } else if (url === '/api/workspaces/A/files/a' && init?.method === 'DELETE') {
        body = await remove()
      } else if (url === '/api/workspaces/B') {
        body = { workspace: { ...workspace(team).workspace, id: 'B' } }
      } else if (url === '/api/workspaces/B/files') {
        body = { success: true, files: [{ id: 'other', workspaceId: 'B', size: 1 }] }
      } else if (url === '/api/users/me/usage-limits?workspaceId=B') body = meter(5)
      else throw new Error(url)
      return Response.json(body, { status: body === denied ? 403 : body === failed ? 500 : 200 })
    })
  )
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

it.each(['confirmed deletion or absence', 'disconnected'])(
  'refreshes list and meter after DELETE (%s)',
  async (outcome) => {
    await render()
    check(['a', 'b'], 40)
    expect(identity.mock.calls).toEqual([['no-store'], ['no-store']])
    if (outcome === 'disconnected') remove.mockRejectedValueOnce(new Error(outcome))
    files.mockReturnValue(list('b', 'c'))
    usage.mockReturnValue(meter(20))
    await deleteFirst()
    expect(remove).toHaveBeenCalledOnce()
    check(['b', 'c'], 20)
  }
)

it('reconciles a JSON 500 without assuming DELETE committed or repeating it', async () => {
  await render()
  remove.mockReturnValue(failed)
  const listed = defer(files)
  usage.mockReturnValue(meter(20))
  const file = state.files[0]
  await act(async () => expect(await state.deleteFile(file)).toBe(false))
  expect(state.files.map((file) => file.id)).toEqual(['a', 'b'])
  await listed(list('b'))
  expect(remove).toHaveBeenCalledOnce()
  check(['b'], 20)
  remove.mockReturnValue({ success: true })
  files.mockReturnValue(list('b'))
  await act(async () => expect(await state.deleteFile(file)).toBe(true))
  check(['b'], 20)
})

it('preserves a concurrent upload and confirmed usage on failed refresh after DELETE', async () => {
  await render()
  const deleted = defer(remove)
  await deleteFirst()
  files.mockReturnValue(list('a', 'b', 'c'))
  usage.mockReturnValue(meter(70))
  await upload()
  files.mockRejectedValueOnce(new Error('offline'))
  usage.mockRejectedValueOnce(new Error('offline'))
  identity.mockReturnValue(workspace(personal, '2026-02-01'))
  await deleted({ success: true })
  expect(files).toHaveBeenCalledTimes(3)
  expect(usage).toHaveBeenCalledTimes(3)
  check(['b', 'c'], 70)
})

it('keeps rows and settles loading on rejected deletion during refresh', async () => {
  await render()
  const stale = defer(files)
  await upload()
  remove.mockReturnValue(denied)
  await deleteFirst()
  expect(files).toHaveBeenCalledTimes(2)
  expect(usage).toHaveBeenCalledTimes(2)
  await stale(list('a', 'b', 'c'))
  check(['a', 'b', 'c'], 40)
})

it('ignores upload reconciliation delivered after confirmed deletion', async () => {
  await render()
  const oldList = defer(files)
  const oldUsage = defer(usage)
  await upload()
  files.mockReturnValue(failed)
  usage.mockReturnValue(meter(25))
  await deleteFirst()
  await oldUsage(meter(90))
  await oldList(list('a', 'b', 'c'))
  check(['b'], 25)
})

it.each(['workspace', 'usage'])('clears prior usage after a %s 403', async (resource) => {
  await render()
  const request = resource === 'workspace' ? identity : usage
  request.mockReturnValue(denied)
  await upload()
  check(['a', 'b'], null)
})

it.each([
  [personal, { type: 'user', userId: 'bob' }],
  [personal, team],
  [team, personal],
])('discards prior usage on reassignment from %j to %j', async (from, to) => {
  identity.mockReturnValue(workspace(from))
  await render()
  check(['a', 'b'], 40)
  identity.mockReturnValue(workspace(to))
  usage.mockReturnValue(failed)
  await upload()
  check(['a', 'b'], null)
})

it.each([meter(88), failed])('rechecks a switched payer after %j in flight', async (result) => {
  await render()
  const pending = defer(usage)
  await upload()
  identity.mockReturnValue(workspace(team))
  usage.mockReturnValue(meter(8))
  await pending(result)
  check(['a', 'b'], 8)
})

it('rejects usage straddling a workspace modification even if the owner matches again', async () => {
  const pending = defer(usage)
  await render()
  identity.mockReturnValue(workspace(personal, '2026-02-01'))
  usage.mockReturnValue(meter(19))
  await pending(meter(88))
  check(['a', 'b'], 19)
})

it.each([false, true])('follows a payer change after a rename (navigate=%s)', async (navigate) => {
  await render()
  identity
    .mockReturnValueOnce(workspace(personal, '2026-02-01'))
    .mockReturnValue(workspace(team, '2026-03-01'))
  usage.mockReturnValueOnce(meter(30)).mockReturnValueOnce(meter(80))
  const finish = defer(usage)
  await upload()
  expect(state.storageInfo).toBeNull()
  if (navigate) await render('B')
  await finish(meter(8))
  if (navigate) check(['other'], 5)
  else check(['a', 'b'], 8)
  expect(usage).toHaveBeenCalledTimes(4)
})

it('supersedes a delayed identity check on authority change without losing deletion', async () => {
  await render()
  const deleted = defer(remove)
  await deleteFirst()
  const delayed = defer(identity)
  await upload()
  identity.mockReturnValue(workspace(team))
  usage.mockReturnValue(meter(7))
  await refresh()
  await delayed(denied)
  expect(state.storageInfo?.usedBytes).toBe(7)
  files.mockReturnValue(failed)
  usage.mockReturnValue(failed)
  await deleted({ success: true })
  check(['b'], 7)
})

it('isolates reads and mutations across A → B → A', async () => {
  await render()
  const deleted = defer(remove)
  const oldList = defer(files)
  const oldUsage = defer(usage)
  await deleteFirst()
  await upload()
  await render('B')
  check(['other'], 5)
  files.mockReturnValue(list('a', 'new'))
  usage.mockReturnValue(meter(3))
  await render()
  await deleted({ success: true })
  await oldList(list('b'))
  await oldUsage(meter(99))
  check(['a', 'new'], 3)
  expect(files).toHaveBeenCalledTimes(3)
})

it('stops reconciliation and authority listeners on unmount', async () => {
  await render()
  const uploaded = defer(post)
  await upload()
  act(() => root.unmount())
  vi.mocked(fetch).mockClear()
  await uploaded({ success: true })
  await refresh()
  expect(fetch).not.toHaveBeenCalled()
})
