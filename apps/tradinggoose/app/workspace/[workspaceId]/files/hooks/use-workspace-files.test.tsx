/** @vitest-environment jsdom */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { useWorkspaceFilesManager } from './use-workspace-files'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
const files = ['A', 'B', 'C'].map((id) => ({
  id,
  workspaceId: 'ws',
  name: `${id}.txt`,
  size: 40,
  key: id,
  path: id,
  type: 'text/plain',
  uploadedBy: 'actor',
  uploadedAt: new Date(0),
}))
const usage = (usedBytes: number) => ({
  success: true,
  storage: { usedBytes, limitBytes: 200, percentUsed: usedBytes / 2 },
  usage: { tier: { displayName: 'Team', monthlyPriceUsd: 30 } },
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
afterEach(() => vi.unstubAllGlobals())

it.each([
  ['ordinary', 'none'],
  ['absent', 'none'],
  ['cleanup failure', 'none'],
  ['ordinary', 'list'],
  ['ordinary', 'usage'],
  ['ordinary', 'both'],
  ['absent', 'both'],
  ['cleanup failure', 'both'],
  ['logical failure', 'none'],
] as const)(
  'B3.4/B3.7 real hook automatically reconciles %s deletion with %s refresh failure',
  async (outcome, failure) => {
    const deletion = deferred<Response>()
    const list = deferred<Response>()
    const storage = deferred<Response>()
    let deleting = false
    let latest!: ReturnType<typeof useWorkspaceFilesManager>
    const fetch = vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === 'DELETE') {
        deleting = true
        return deletion.promise
      }
      if (url === '/api/workspaces/ws/files')
        return deleting ? list.promise : Response.json({ success: true, files })
      if (url === '/api/users/me/usage-limits?workspaceId=ws')
        return deleting ? storage.promise : Response.json(usage(120))
      throw new Error(`Unexpected unscoped request: ${url}`)
    })
    vi.stubGlobal('fetch', fetch)
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    function Harness() {
      latest = useWorkspaceFilesManager('ws')
      return null
    }
    const root = createRoot(document.createElement('div'))
    try {
      await act(async () => root.render(<Harness />))
      expect(latest.storageInfo?.usedBytes).toBe(120)
      expect(latest.files.map((f) => f.id)).toEqual(['A', 'B', 'C'])
      let deletingPromise!: Promise<void>
      await act(async () => {
        deletingPromise = latest.deleteFile(files[0])
      })
      expect(latest.files.map((f) => f.id)).toEqual(['B', 'C'])
      expect(latest.storageInfo?.usedBytes).toBe(120)
      await act(async () =>
        deletion.resolve(
          outcome === 'logical failure'
            ? Response.json({ success: false, error: 'Permission lost' }, { status: 403 })
            : Response.json({ success: true })
        )
      )
      if (outcome === 'logical failure') {
        await act(async () => deletingPromise)
        expect(latest.files.map((f) => f.id)).toEqual(['A', 'B', 'C'])
        expect(fetch.mock.calls.filter(([url]) => url.includes('usage-limits'))).toHaveLength(1)
        expect(latest.storageInfo?.usedBytes).toBe(120)
        return
      }
      // No manual reload: both scoped reads start as a consequence of DELETE success.
      expect(fetch.mock.calls.filter(([url]) => url === '/api/workspaces/ws/files')).toHaveLength(2)
      expect(
        fetch.mock.calls.filter(([url]) => url === '/api/users/me/usage-limits?workspaceId=ws')
      ).toHaveLength(2)
      expect(latest.storageInfo?.usedBytes).toBe(120)
      await act(async () => {
        list.resolve(
          failure === 'list' || failure === 'both'
            ? Response.json({ success: false }, { status: 500 })
            : Response.json({ success: true, files: files.slice(1) })
        )
        storage.resolve(
          failure === 'usage' || failure === 'both'
            ? Response.json({ success: false }, { status: 500 })
            : Response.json(usage(80))
        )
        await deletingPromise
      })
      expect(latest.files.map((f) => f.id)).toEqual(['B', 'C'])
      expect(latest.storageInfo?.usedBytes).toBe(
        failure === 'usage' || failure === 'both' ? 120 : 80
      )
      expect(latest.tierDisplayName).toBe('Team')
      expect(latest.deletingFileId).toBeNull()
      // A successful empty list is meaningful after a failed read; known survivors are not permanent.
      fetch.mockImplementation(async (url) =>
        url.includes('usage-limits')
          ? Response.json(usage(0))
          : Response.json({ success: true, files: [] })
      )
      await act(async () => latest.loadFiles())
      expect(latest.files).toEqual([])
    } finally {
      await act(async () => root.unmount())
    }
  }
)

it.each([false, true])(
  'B3.7 ignores pre-delete reads after reconciliation (workspace switched: %s)',
  async (switchWorkspace) => {
    let latest!: ReturnType<typeof useWorkspaceFilesManager>
    let stale = false
    const oldList = deferred<Response>()
    const oldUsage = deferred<Response>()
    const fetch = vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === 'DELETE') return Response.json({ success: true })
      if (stale) return url.includes('usage-limits') ? oldUsage.promise : oldList.promise
      return url.includes('usage-limits')
        ? Response.json(usage(80))
        : Response.json({ success: true, files: files.slice(1) })
    })
    vi.stubGlobal('fetch', fetch)
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    function Harness({ id }: { id: string }) {
      latest = useWorkspaceFilesManager(id)
      return null
    }
    const root = createRoot(document.createElement('div'))
    try {
      await act(async () => root.render(<Harness id='ws' />))
      stale = true
      let pendingList!: Promise<void>
      let pendingUsage!: Promise<void>
      await act(async () => {
        pendingList = latest.loadFiles()
        pendingUsage = latest.loadStorageInfo()
      })
      stale = false
      await act(async () => latest.deleteFile(files[0]))
      if (switchWorkspace) await act(async () => root.render(<Harness id='next' />))
      await act(async () => {
        oldList.resolve(Response.json({ success: true, files }))
        oldUsage.resolve(Response.json(usage(120)))
        await Promise.all([pendingList, pendingUsage])
      })
      expect(latest.files.map((f) => f.id)).toEqual(['B', 'C'])
      expect(latest.storageInfo?.usedBytes).toBe(80)
      expect(fetch.mock.calls.map(([url]) => url)).toContain(
        `/api/users/me/usage-limits?workspaceId=${switchWorkspace ? 'next' : 'ws'}`
      )
    } finally {
      await act(async () => root.unmount())
    }
  }
)

it.each(['none', 'list', 'usage', 'both'])(
  'E2 real upload/delete overlap preserves current survivors and confirmed usage with %s refresh failure',
  async (failure) => {
    const upload = deferred<Response>()
    const deletion = deferred<Response>()
    const list = deferred<Response>()
    const storage = deferred<Response>()
    const added = { ...files[0], id: 'D', name: 'D.txt', key: 'D', path: 'D' }
    const uploaded = [...files, added]
    let phase: 'initial' | 'uploaded' | 'deleted' = 'initial'
    let latest!: ReturnType<typeof useWorkspaceFilesManager>
    const fetch = vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === 'POST') return upload.promise
      if (options?.method === 'DELETE') return deletion.promise
      if (url === '/api/workspaces/ws/files')
        return phase === 'deleted'
          ? list.promise
          : Response.json({ success: true, files: phase === 'uploaded' ? uploaded : files })
      if (url === '/api/users/me/usage-limits?workspaceId=ws')
        return phase === 'deleted'
          ? storage.promise
          : Response.json(usage(phase === 'uploaded' ? 160 : 120))
      throw new Error(`Unexpected unscoped request: ${url}`)
    })
    vi.stubGlobal('fetch', fetch)
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    function Harness() {
      latest = useWorkspaceFilesManager('ws')
      return null
    }
    const root = createRoot(document.createElement('div'))
    try {
      await act(async () => root.render(<Harness />))
      let uploading!: Promise<void>
      let deleting!: Promise<void>
      await act(async () => {
        uploading = latest.uploadFiles([new File(['content'], 'D.txt', { type: 'text/plain' })])
      })
      await act(async () => {
        deleting = latest.deleteFile(files[0])
      })
      expect(latest.files.map((f) => f.id)).toEqual(['B', 'C'])
      expect(latest.storageInfo?.usedBytes).toBe(120)
      phase = 'uploaded'
      await act(async () => {
        upload.resolve(Response.json({ success: true }))
        await uploading
      })
      expect(latest.files.map((f) => f.id)).toEqual(['A', 'B', 'C', 'D'])
      expect(latest.storageInfo?.usedBytes).toBe(160)
      expect(latest.deletingFileId).toBe('A')
      phase = 'deleted'
      await act(async () => {
        deletion.resolve(Response.json({ success: true }))
      })
      // Confirmed removal uses the current list, retaining D before either refresh completes.
      expect(latest.files.map((f) => f.id)).toEqual(['B', 'C', 'D'])
      expect(latest.storageInfo?.usedBytes).toBe(160)
      expect(
        fetch.mock.calls.filter(
          ([url, options]) => url === '/api/workspaces/ws/files' && !options?.method
        )
      ).toHaveLength(3)
      expect(fetch.mock.calls.filter(([url]) => url.includes('usage-limits'))).toHaveLength(3)
      await act(async () => {
        list.resolve(
          failure === 'list' || failure === 'both'
            ? Response.json({ success: false }, { status: 500 })
            : Response.json({ success: true, files: [...files.slice(1), added] })
        )
        storage.resolve(
          failure === 'usage' || failure === 'both'
            ? Response.json({ success: false }, { status: 500 })
            : Response.json(usage(120))
        )
        await deleting
      })
      expect(latest.files.map((f) => f.id)).toEqual(['B', 'C', 'D'])
      expect(latest.storageInfo?.usedBytes).toBe(
        failure === 'usage' || failure === 'both' ? 160 : 120
      )
      expect(latest.deletingFileId).toBeNull()
    } finally {
      await act(async () => root.unmount())
    }
  }
)

it.each(
  ['http', 'logical', 'network', 'json'].flatMap((failure) =>
    [false, true].map((staleFirst) => ({ failure, staleFirst }))
  )
)(
  'K2.1 real-hook $failure deletion failure settles loading with stale read first=$staleFirst',
  async ({ failure, staleFirst }) => {
    const stale = deferred<Response>()
    const deletion = deferred<Response>()
    let lists = 0
    let reads = 0
    let latest!: ReturnType<typeof useWorkspaceFilesManager>
    const fetch = vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === 'DELETE') {
        const response = await deletion.promise
        if (failure === 'network') throw new Error('Connection lost')
        return response
      }
      if (url === '/api/workspaces/ws/files') {
        lists++
        if (lists === 2) return stale.promise
        return lists === 1
          ? Response.json({ success: true, files })
          : Response.json({ success: false }, { status: 500 })
      }
      if (url === '/api/users/me/usage-limits?workspaceId=ws')
        return ++reads === 1
          ? Response.json(usage(120))
          : Response.json({ success: false }, { status: 500 })
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetch)
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    function Harness() {
      latest = useWorkspaceFilesManager('ws')
      return null
    }
    const root = createRoot(document.createElement('div'))
    try {
      await act(async () => root.render(<Harness />))
      let pending!: Promise<void>
      await act(async () => {
        pending = latest.loadFiles()
      })
      expect(latest.loading).toBe(true)
      let deleting!: Promise<void>
      await act(async () => {
        deleting = latest.deleteFile(files[0])
      })
      expect(latest.files.map((file) => file.id)).toEqual(['B', 'C'])
      const finishStale = async () => {
        stale.resolve(Response.json({ success: true, files: [] }))
        await pending
      }
      if (staleFirst) {
        await act(finishStale)
        expect(latest.loading).toBe(true)
      }
      await act(async () => {
        deletion.resolve(
          failure === 'json'
            ? new Response('invalid JSON', { status: 500 })
            : Response.json(
                { success: false, error: 'Deletion failed' },
                { status: failure === 'http' ? 403 : 200 }
              )
        )
        await deleting
      })
      expect(latest.loading).toBe(false)
      expect(latest.files.map((file) => file.id)).toEqual(['A', 'B', 'C'])
      expect(latest.storageInfo?.usedBytes).toBe(120)
      expect(latest.deletingFileId).toBeNull()
      if (!staleFirst) await act(finishStale)
      expect(latest.loading).toBe(false)
      expect(latest.files.map((file) => file.id)).toEqual(['A', 'B', 'C'])
      expect(latest.storageInfo?.usedBytes).toBe(120)
      expect(latest.storageLoading).toBe(false)
      const refreshes = failure === 'network' || failure === 'json'
      expect(lists).toBe(refreshes ? 3 : 2)
      expect(reads).toBe(refreshes ? 2 : 1)
    } finally {
      await act(async () => root.unmount())
    }
  }
)

it.each([false, true])(
  'K2.2 failed deletion cannot settle a newer list request (workspace switched: %s)',
  async (switchWorkspace) => {
    const oldList = deferred<Response>()
    const newerList = deferred<Response>()
    const deletion = deferred<Response>()
    let lists = 0
    let latest!: ReturnType<typeof useWorkspaceFilesManager>
    const nextFiles = [{ ...files[0], id: 'D', workspaceId: switchWorkspace ? 'next' : 'ws' }]
    const fetch = vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === 'DELETE') return deletion.promise
      if (url.includes('usage-limits')) return Response.json(usage(url.endsWith('next') ? 40 : 120))
      lists++
      return lists === 1
        ? Response.json({ success: true, files })
        : lists === 2
          ? oldList.promise
          : newerList.promise
    })
    vi.stubGlobal('fetch', fetch)
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    function Harness({ id }: { id: string }) {
      latest = useWorkspaceFilesManager(id)
      return null
    }
    const root = createRoot(document.createElement('div'))
    try {
      await act(async () => root.render(<Harness id='ws' />))
      let pendingOld!: Promise<void>
      let deleting!: Promise<void>
      await act(async () => {
        pendingOld = latest.loadFiles()
      })
      await act(async () => {
        deleting = latest.deleteFile(files[0])
      })
      let pendingNew: Promise<void> | undefined
      await act(async () => {
        if (switchWorkspace) root.render(<Harness id='next' />)
        else pendingNew = latest.loadFiles()
      })
      expect(latest.loading).toBe(true)
      await act(async () => {
        deletion.resolve(Response.json({ success: false }, { status: 403 }))
        await deleting
        oldList.resolve(Response.json({ success: true, files: [] }))
        await pendingOld
      })
      expect(latest.loading).toBe(true)
      expect(latest.files.map((file) => file.id)).toEqual(switchWorkspace ? [] : ['A', 'B', 'C'])
      expect(latest.storageInfo?.usedBytes).toBe(switchWorkspace ? 40 : 120)
      await act(async () => {
        newerList.resolve(Response.json({ success: true, files: nextFiles }))
        await pendingNew
      })
      expect(latest.loading).toBe(false)
      expect(latest.files.map((file) => file.id)).toEqual(['D'])
      expect(latest.storageInfo?.usedBytes).toBe(switchWorkspace ? 40 : 120)
    } finally {
      await act(async () => root.unmount())
    }
  }
)
