/** @vitest-environment node */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fetch as networkFetch } from 'undici'
import { expect, it, vi } from 'vitest'
import { COPILOT_CONTEXT_PART } from '@/lib/copilot/native/contract'
import { nativeAdmissionId } from '@/lib/copilot/native/identity'
import { POST } from '@/app/api/copilot/native/tool/route'
import { createCopilotWorkerClient } from './worker-client'
import type { CopilotJob } from './worker-contract'

const m = vi.hoisted(() => ({
  after: vi.fn(),
  authorize: vi.fn(),
  active: vi.fn(),
  job: vi.fn(),
  owner: vi.fn(),
  messages: vi.fn(),
  embedding: vi.fn(),
  select: vi.fn(),
}))
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: m.after,
}))
vi.mock('@tradinggoose/db', () => ({ db: { select: m.select } }))
vi.mock('@/lib/embeddings/utils', () => ({ generateSearchEmbedding: m.embedding }))
vi.mock('@/lib/copilot/native/target', () => ({
  authorizeNativeConversationScope: m.authorize,
}))
vi.mock('@/lib/copilot/agent/ownership', () => ({
  readCopilotJob: m.job,
  readCopilotThreadOwnership: m.owner,
}))
vi.mock('@/lib/copilot/agent/receipts', () => ({ assertCopilotRunActive: m.active }))
vi.mock('@/lib/mastra/runtime', () => ({
  getNativeMemoryStore: async () => ({ listMessagesById: m.messages }),
}))
vi.mock('@/lib/copilot/settings.server', () => ({
  resolveCopilotModel: async () => ({
    providerId: 'openai',
    modelId: 'gpt-5',
    apiKey: 'synthetic-preparation-only-key',
  }),
}))

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

// Opt in: COPILOT_TEST_NGINX=/absolute/path/to/nginx bun run test prepare-ingress.test.ts
it.skipIf(!process.env.COPILOT_TEST_NGINX)(
  'keeps authenticated @docs preparation alive for 90 seconds through a 60-second NGINX ingress',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'copilot-prepare-ingress-'))
    const scope = { actorUserId: 'actor', workspaceId: 'workspace' }
    const requestId = '328ef60d-359d-4de0-99d4-5af8e5423c38'
    const jobId = nativeAdmissionId(scope, requestId)
    const job: CopilotJob = {
      request: {
        command: 'message',
        requestId,
        workspaceId: scope.workspaceId,
        model: 'openai/gpt-5',
      },
      actorUserId: scope.actorUserId,
      toolContexts: [],
      threadId: jobId,
      runId: jobId,
      jobId,
      messageId: jobId,
    }
    const fence = { runId: 'thread-owner', ownerId: jobId, generation: 1 }
    m.active.mockResolvedValue(undefined)
    m.job.mockResolvedValue({ id: jobId, runId: jobId })
    m.owner.mockResolvedValue({ ...fence, live: true })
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
    const chain = {
      from: () => chain,
      orderBy: () => chain,
      limit: vi
        .fn()
        .mockResolvedValueOnce([{ chunkId: 'indexed' }])
        .mockResolvedValueOnce([
          {
            chunkId: 'indexed',
            chunkText: 'Prepared documentation',
            headerText: 'Agents',
            sourceLink: 'https://docs.example.test/agents',
            similarity: 1,
          },
        ]),
    }
    m.select.mockReturnValue(chain)
    let heldAt = 0
    let releasedAt = 0
    m.embedding.mockImplementation(async (_query, context) => {
      heldAt = performance.now()
      await delay(90_000, undefined, { signal: context.signal })
      releasedAt = performance.now()
      return { embedding: [0.1], model: 'mock/embedding', tokens: {}, usage: {}, cost: {} }
    })
    const upstream = createServer(async (incoming, outgoing) => {
      const connection = new AbortController()
      outgoing.on('close', () => connection.abort())
      try {
        if (incoming.url === '/silent') {
          await delay(90_000, undefined, { signal: connection.signal })
          outgoing.end('late')
          return
        }
        const chunks: Buffer[] = []
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
        const response = await POST(
          new Request('http://studio.test/api/copilot/native/tool', {
            method: 'POST',
            headers: {
              authorization: incoming.headers.authorization!,
              'content-type': 'application/json',
            },
            body: Buffer.concat(chunks).toString(),
            signal: connection.signal,
          })
        )
        outgoing.writeHead(response.status, Object.fromEntries(response.headers))
        await pipeline(
          Readable.fromWeb(response.body! as import('node:stream/web').ReadableStream),
          outgoing
        )
      } catch (error) {
        if (!connection.signal.aborted) outgoing.destroy(error as Error)
      }
    })
    const upstreamPort = await listen(upstream)
    const reservation = createServer()
    const ingressPort = await listen(reservation)
    await new Promise<void>((resolve) => reservation.close(() => resolve()))
    await writeFile(
      join(directory, 'nginx.conf'),
      `
      pid ${directory}/nginx.pid;
      error_log ${directory}/error.log info;
      events {}
      http {
        access_log ${directory}/access.log;
        client_body_temp_path ${directory}/body;
        proxy_temp_path ${directory}/proxy;
        fastcgi_temp_path ${directory}/fastcgi;
        uwsgi_temp_path ${directory}/uwsgi;
        scgi_temp_path ${directory}/scgi;
        server {
          listen 127.0.0.1:${ingressPort};
          location = /health { return 200 'ready'; }
          location / {
            proxy_pass http://127.0.0.1:${upstreamPort};
            proxy_http_version 1.1;
            proxy_read_timeout 60s;
          }
        }
      }
    `
    )
    const nginx = spawn(
      process.env.COPILOT_TEST_NGINX!,
      ['-p', directory, '-c', 'nginx.conf', '-g', 'daemon off;'],
      { stdio: 'pipe' }
    )
    const origin = `http://127.0.0.1:${ingressPort}`
    const receipts: { at: number; text: string }[] = []
    const startedAt = performance.now()
    try {
      await vi.waitFor(
        async () => expect((await networkFetch(`${origin}/health`)).status).toBe(200),
        { timeout: 5000 }
      )
      vi.stubEnv('INTERNAL_API_SECRET', 'synthetic-ingress-only-secret-123456')
      vi.stubEnv('COPILOT_STUDIO_ORIGIN', origin)
      vi.stubGlobal('fetch', async (url: URL, options: RequestInit) => {
        const response = await networkFetch(
          String(url),
          options as Parameters<typeof networkFetch>[1]
        )
        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toContain('text/event-stream')
        return new Response(
          (response.body as unknown as ReadableStream<Uint8Array>).pipeThrough(
            new TransformStream({
              transform(chunk, controller) {
                receipts.push({
                  at: performance.now() - startedAt,
                  text: new TextDecoder().decode(chunk),
                })
                controller.enqueue(chunk)
              },
            })
          ),
          { status: response.status, headers: Object.fromEntries(response.headers) }
        )
      })
      const silent = networkFetch(`${origin}/silent`).then(async (response) => ({
        status: response.status,
        at: performance.now() - startedAt,
        text: await response.text(),
      }))
      const inference = vi.fn()
      const prepared = await createCopilotWorkerClient(job).call('prepare', { fence })
      inference(prepared)
      expect(releasedAt - heldAt).toBeGreaterThanOrEqual(90_000)
      expect(prepared.contexts).toEqual([
        {
          type: 'docs',
          tag: '@docs',
          content: JSON.stringify([
            {
              id: 1,
              title: 'Agents',
              url: 'https://docs.example.test/agents',
              content: 'Prepared documentation',
              similarity: 1,
            },
          ]),
        },
      ])
      expect(prepared.run.model).toBe('openai/gpt-5')
      expect(m.embedding).toHaveBeenCalledExactlyOnceWith(
        'How do workflow agents work?',
        expect.objectContaining({
          actorUserId: scope.actorUserId,
          workspaceId: scope.workspaceId,
          signal: expect.any(AbortSignal),
        })
      )
      expect(inference).toHaveBeenCalledOnce()
      const text = receipts.map((item) => item.text).join('')
      expect(text.match(/: keepalive\n\n/g)).toHaveLength(4)
      expect(text.match(/^data: /gm)).toHaveLength(1)
      expect(receipts[0].at).toBeLessThan(5000)
      const heartbeats = receipts.filter((item) => item.text.includes(': keepalive'))
      for (let index = 1; index < heartbeats.length; index++)
        expect(heartbeats[index].at - heartbeats[index - 1].at).toBeLessThan(30_000)
      const timeout = await silent
      expect(timeout.status).toBe(504)
      expect(timeout.at).toBeGreaterThanOrEqual(60_000)
      expect(timeout.at).toBeLessThan(65_000)
      expect(await readFile(join(directory, 'error.log'), 'utf8')).toContain('upstream timed out')
      await Promise.all(m.after.mock.calls.map(([callback]) => callback()))
      console.info(
        'NGINX prepare receipt',
        JSON.stringify({
          idleTimeoutMs: 60_000,
          heldMs: Math.round(releasedAt - heldAt),
          heartbeatMs: heartbeats.map((item) => Math.round(item.at)),
          completionMs: Math.round(performance.now() - startedAt),
          preparedResults: 1,
          silentStatus: timeout.status,
          silentTimeoutMs: Math.round(timeout.at),
        })
      )
    } finally {
      if (nginx.exitCode === null) {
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
