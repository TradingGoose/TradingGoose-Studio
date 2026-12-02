/** @vitest-environment node */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { TransformStream } from 'node:stream/web'
import { setTimeout as delay } from 'node:timers/promises'
import { Response as NetworkResponse, fetch as networkFetch } from 'undici'
import { expect, it, vi } from 'vitest'
import { COPILOT_CONTEXT_PART } from '@/lib/copilot/native/contract'
import { nativeAdmissionId } from '@/lib/copilot/native/identity'
import { POST } from '@/app/api/copilot/native/tool/route'
import { createCopilotWorkerClient } from './worker-client'
import type { CopilotJob } from './worker-contract'

const m = vi.hoisted(() => ({
  after: vi.fn(),
  messages: vi.fn(),
  embedding: vi.fn(),
  limit: vi.fn(),
}))
vi.mock('next/server', async (original) => ({ ...(await original<object>()), after: m.after }))
vi.mock('@tradinggoose/db', () => {
  const select = { from: () => select, orderBy: () => select, limit: m.limit }
  return { db: { select: () => select } }
})
vi.mock('@/lib/embeddings/utils', () => ({ generateSearchEmbedding: m.embedding }))
vi.mock('@/lib/copilot/native/target', () => ({ authorizeNativeConversationScope: vi.fn() }))
vi.mock('@/lib/copilot/agent/receipts', () => ({ assertCopilotRunActive: async () => {} }))
vi.mock('@/lib/copilot/agent/ownership', () => ({
  readCopilotJob: async () => ({ id: jobId, runId: jobId }),
  readCopilotThreadOwnership: async () => ({ ...fence, live: true }),
}))
vi.mock('@/lib/mastra/runtime', () => ({
  getNativeMemoryStore: async () => ({ listMessagesById: m.messages }),
}))
vi.mock('@/lib/copilot/settings.server', () => ({
  resolveCopilotModel: async () => ({
    providerId: 'openai',
    modelId: 'gpt-5',
    apiKey: 'fixture-key',
  }),
}))

const scope = { actorUserId: 'actor', workspaceId: 'workspace' }
const request = {
  command: 'message',
  requestId: '328ef60d-359d-4de0-99d4-5af8e5423c38',
  workspaceId: scope.workspaceId,
  model: 'openai/gpt-5',
} as const
const jobId = nativeAdmissionId(scope, request.requestId)
const job: CopilotJob = {
  request,
  actorUserId: scope.actorUserId,
  toolContexts: [],
  threadId: jobId,
  runId: jobId,
  jobId,
  messageId: jobId,
}
const fence = { runId: 'thread-owner', ownerId: jobId, generation: 1 }
const doc = {
  chunkId: 'indexed',
  chunkText: 'Prepared documentation',
  headerText: 'Agents',
  sourceLink: 'https://docs.example.test/agents',
  similarity: 1,
}

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

// Opt in with COPILOT_TEST_NGINX=/absolute/path/to/nginx.
it.skipIf(!process.env.COPILOT_TEST_NGINX)(
  'keeps authenticated @docs preparation alive for 90 seconds through a 60-second NGINX ingress',
  async () => {
    m.messages.mockResolvedValue({
      messages: [
        {
          content: {
            parts: [
              { type: 'text', text: '@docs How do workflow agents work?' },
              { type: COPILOT_CONTEXT_PART, data: [{ kind: 'docs', label: 'docs' }] },
            ],
          },
        },
      ],
    })
    m.limit.mockResolvedValueOnce([{ chunkId: doc.chunkId }]).mockResolvedValueOnce([doc])
    let heldMs = 0
    m.embedding.mockImplementation(async (_query, { signal }) => {
      const start = performance.now()
      do {
        await delay(Math.ceil(90_000 - heldMs), undefined, { signal })
        heldMs = performance.now() - start
      } while (heldMs < 90_000)
      return { embedding: [0.1], model: 'mock/embedding', tokens: {}, usage: {}, cost: {} }
    })
    const upstream = createServer(async (incoming, outgoing) => {
      if (incoming.url === '/silent') return // No upstream bytes before NGINX's idle deadline.
      const abort = new AbortController()
      outgoing.on('close', () => abort.abort())
      try {
        const response = await POST(
          new Request('http://studio.test/api/copilot/native/tool', {
            method: 'POST',
            headers: {
              authorization: incoming.headers.authorization!,
              'content-type': 'application/json',
            },
            body: await text(incoming),
            signal: abort.signal,
          })
        )
        outgoing.writeHead(response.status, Object.fromEntries(response.headers))
        await pipeline(
          Readable.fromWeb(response.body! as import('node:stream/web').ReadableStream),
          outgoing
        )
      } catch (error) {
        if (!abort.signal.aborted) outgoing.destroy(error as Error)
      }
    })
    const directory = await mkdtemp(join(tmpdir(), 'copilot-prepare-ingress-'))
    const reservation = createServer()
    const port = await listen(reservation)
    await new Promise<void>((resolve) => reservation.close(() => resolve()))
    const origin = `http://127.0.0.1:${port}`
    await writeFile(
      join(directory, 'nginx.conf'),
      `
      pid nginx.pid; error_log ${directory}/error.log;
      events {}
      http {
        access_log off;
        client_body_temp_path body; proxy_temp_path proxy; fastcgi_temp_path fastcgi;
        uwsgi_temp_path uwsgi; scgi_temp_path scgi;
        server {
          listen 127.0.0.1:${port};
          location = /health { return 200; }
          location / { proxy_pass http://127.0.0.1:${await listen(upstream)}; proxy_read_timeout 60s; }
        }
      }`
    )
    const nginx = spawn(process.env.COPILOT_TEST_NGINX!, [
      '-p',
      directory,
      '-c',
      'nginx.conf',
      '-g',
      'daemon off;',
    ])
    try {
      await vi.waitFor(
        async () => expect((await networkFetch(`${origin}/health`)).status).toBe(200),
        { timeout: 5000 }
      )
      vi.stubEnv('INTERNAL_API_SECRET', 'synthetic-ingress-only-secret-123456')
      vi.stubEnv('COPILOT_STUDIO_ORIGIN', origin)
      const startedAt = performance.now()
      const heartbeats: number[] = []
      let frames = ''
      vi.stubGlobal('fetch', async (url: URL, options: Parameters<typeof networkFetch>[1]) => {
        const response = await networkFetch(String(url), options)
        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toContain('text/event-stream')
        const body = response.body!.pipeThrough(
          new TransformStream({
            transform(chunk, controller) {
              frames += new TextDecoder().decode(chunk)
              const count = frames.split(': keepalive\n\n').length - 1
              while (heartbeats.length < count) heartbeats.push(performance.now() - startedAt)
              controller.enqueue(chunk)
            },
          })
        )
        return new NetworkResponse(body, { headers: response.headers })
      })
      const silent = networkFetch(`${origin}/silent`).then(async (response) => {
        await response.text()
        return { status: response.status, ms: performance.now() - startedAt }
      })
      const prepared = await createCopilotWorkerClient(job).call('prepare', { fence })
      expect(heldMs).toBeGreaterThanOrEqual(90_000)
      expect(prepared.run).toMatchObject({ scope, model: request.model })
      expect(prepared.contexts).toEqual([
        {
          type: 'docs',
          tag: '@docs',
          content: JSON.stringify([
            {
              id: 1,
              title: doc.headerText,
              url: doc.sourceLink,
              content: doc.chunkText,
              similarity: doc.similarity,
            },
          ]),
        },
      ])
      expect(m.embedding).toHaveBeenCalledExactlyOnceWith(
        'How do workflow agents work?',
        expect.objectContaining({ ...scope, signal: expect.any(AbortSignal) })
      )
      expect(frames.match(/^data: /gm)).toHaveLength(1)
      expect(heartbeats).toHaveLength(4)
      expect(heartbeats[0]).toBeLessThan(5000)
      expect(heartbeats.slice(1).every((at, i) => at - heartbeats[i] < 30_000)).toBe(true)
      const timeout = await silent
      expect(timeout.status).toBe(504)
      expect(Math.abs(timeout.ms - 60_000)).toBeLessThan(5000)
      expect(await readFile(join(directory, 'error.log'), 'utf8')).toContain('upstream timed out')
      await m.after.mock.calls[0][0]()
      console.info('NGINX prepare receipt', {
        heldMs,
        heartbeats,
        completionMs: performance.now() - startedAt,
        silent: timeout,
      })
    } finally {
      if (nginx.exitCode === null && nginx.signalCode === null) {
        nginx.kill('SIGTERM')
        await once(nginx, 'exit')
      }
      upstream.closeAllConnections()
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await rm(directory, { recursive: true, force: true })
    }
  },
  110_000
)
