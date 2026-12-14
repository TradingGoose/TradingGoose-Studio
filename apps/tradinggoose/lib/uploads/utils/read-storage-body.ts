import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { readResponseWithSizeLimit } from '@ai-sdk/provider-utils'

export async function readStorageBody(
  stream: ReadableStream<Uint8Array> | NodeReadableStream<Uint8Array>,
  key: string,
  maxBytes = Number.POSITIVE_INFINITY,
  contentLength?: number
): Promise<Buffer> {
  const headers =
    contentLength === undefined ? undefined : { 'Content-Length': String(contentLength) }
  const bytes = await readResponseWithSizeLimit({
    response: new Response(stream as ReadableStream<Uint8Array>, { headers }),
    url: key,
    maxBytes,
  })
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}
