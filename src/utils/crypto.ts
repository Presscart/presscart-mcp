import { encodeBase64Url } from './base64.js';

const textEncoder = new TextEncoder();

function toDigestInput(input: string | Uint8Array): Uint8Array<ArrayBuffer> {
  const bytes = typeof input === 'string' ? textEncoder.encode(input) : input;
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return new Uint8Array(bytes);
}

export async function sha256Bytes(input: string | Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await crypto.subtle.digest('SHA-256', toDigestInput(input));
  return new Uint8Array(digest);
}

export async function sha256Base64Url(input: string | Uint8Array): Promise<string> {
  return encodeBase64Url(await sha256Bytes(input));
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = await sha256Bytes(input);
  let hex = '';
  for (let index = 0; index < bytes.byteLength; index += 1) {
    hex += bytes[index].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function constantTimeEqual(left: string, right: string): Promise<boolean> {
  const [leftDigest, rightDigest] = await Promise.all([sha256Bytes(left), sha256Bytes(right)]);
  if (leftDigest.byteLength !== rightDigest.byteLength) {
    return false;
  }

  let diff = 0;
  for (let index = 0; index < leftDigest.byteLength; index += 1) {
    diff |= leftDigest[index] ^ rightDigest[index];
  }
  return diff === 0;
}
