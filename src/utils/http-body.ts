import { concatBytes } from './base64.js';

export type HttpBodyErrorCode =
  | 'too_large'
  | 'invalid_content_length'
  | 'invalid_utf8'
  | 'stream_error';

export class HttpBodyError extends Error {
  constructor(
    readonly code: HttpBodyErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'HttpBodyError';
  }
}

export type BoundedHttpMessage = {
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
};

export type ReadBoundedBytesOptions = {
  maxBytes: number;
  strictContentLength?: boolean;
};

/**
 * Streams a Web-Standard Request or Response body while enforcing a strict byte limit.
 * Checks Content-Length first to reject oversized payloads before reading, then caps the
 * actual streamed bytes and cancels the underlying stream if exceeded.
 */
export async function readBoundedBytes(
  message: BoundedHttpMessage,
  options: ReadBoundedBytesOptions,
): Promise<Uint8Array<ArrayBuffer>> {
  const { maxBytes, strictContentLength = false } = options;
  const contentLength = message.headers.get('content-length');
  if (contentLength !== null) {
    const trimmed = contentLength.trim();
    const parsedLength = trimmed.length > 0 ? Number(trimmed) : Number.NaN;
    if (strictContentLength && (!Number.isSafeInteger(parsedLength) || parsedLength < 0)) {
      throw new HttpBodyError('invalid_content_length', 'Invalid Content-Length header');
    }
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new HttpBodyError('too_large', `Body exceeds maximum size of ${maxBytes} bytes`);
    }
  }

  if (message.body === null) {
    return new Uint8Array(0);
  }

  const reader = message.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new HttpBodyError('too_large', `Body exceeds maximum size of ${maxBytes} bytes`);
      }
      chunks.push(chunk.value);
    }
    return concatBytes(chunks, length);
  } catch (error) {
    if (error instanceof HttpBodyError) throw error;
    throw new HttpBodyError('stream_error', 'Failed to read HTTP body stream', { cause: error });
  } finally {
    reader.releaseLock();
  }
}

export function decodeStrictUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch (error) {
    throw new HttpBodyError('invalid_utf8', 'Invalid UTF-8 body', { cause: error });
  }
}
