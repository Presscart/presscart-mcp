const textEncoder = new TextEncoder();

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_ENCODE_CHUNK_BYTES = 12_288; // Multiple of 3 so intermediate chunks never emit '=' padding.

const BASE64_DECODE_TABLE = new Int8Array(128).fill(-1);
for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
  BASE64_DECODE_TABLE[BASE64_ALPHABET.charCodeAt(index)] = index;
}

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function concatBytes(
  chunks: readonly Uint8Array[],
  totalLength?: number,
): Uint8Array<ArrayBuffer> {
  const length =
    totalLength ?? chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const output = new Uint8Array(length);
  let offset = 0;

  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return offset === length ? output : output.slice(0, offset);
}

function decodeBase64Char(source: string, index: number): number {
  const code = source.charCodeAt(index);
  if (code >= 128) return -1;
  return BASE64_DECODE_TABLE[code];
}

export function decodeStrictBase64(compactBase64: string): Uint8Array<ArrayBuffer> {
  const length = compactBase64.length;
  if (length === 0) {
    return new Uint8Array(0);
  }

  if (length % 4 !== 0) {
    throw new Error('Invalid base64: length must be a multiple of 4.');
  }

  let padding = 0;
  if (compactBase64.charCodeAt(length - 1) === 61 /* '=' */) {
    padding = 1;
    if (compactBase64.charCodeAt(length - 2) === 61 /* '=' */) {
      padding = 2;
    }
  }

  const outputLength = (length / 4) * 3 - padding;
  const output = new Uint8Array(outputLength);
  const fullGroupLimit = padding === 0 ? length : length - 4;

  let outOffset = 0;
  for (let index = 0; index < fullGroupLimit; index += 4) {
    const v0 = decodeBase64Char(compactBase64, index);
    const v1 = decodeBase64Char(compactBase64, index + 1);
    const v2 = decodeBase64Char(compactBase64, index + 2);
    const v3 = decodeBase64Char(compactBase64, index + 3);
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
      throw new Error('Invalid base64 character.');
    }

    output[outOffset] = (v0 << 2) | (v1 >> 4);
    output[outOffset + 1] = ((v1 & 0x0f) << 4) | (v2 >> 2);
    output[outOffset + 2] = ((v2 & 0x03) << 6) | v3;
    outOffset += 3;
  }

  if (padding === 2) {
    const v0 = decodeBase64Char(compactBase64, fullGroupLimit);
    const v1 = decodeBase64Char(compactBase64, fullGroupLimit + 1);
    if (v0 < 0 || v1 < 0) {
      throw new Error('Invalid base64 character.');
    }
    if ((v1 & 0x0f) !== 0) {
      throw new Error('Invalid base64: non-canonical trailing bits.');
    }
    output[outOffset] = (v0 << 2) | (v1 >> 4);
  } else if (padding === 1) {
    const v0 = decodeBase64Char(compactBase64, fullGroupLimit);
    const v1 = decodeBase64Char(compactBase64, fullGroupLimit + 1);
    const v2 = decodeBase64Char(compactBase64, fullGroupLimit + 2);
    if (v0 < 0 || v1 < 0 || v2 < 0) {
      throw new Error('Invalid base64 character.');
    }
    if ((v2 & 0x03) !== 0) {
      throw new Error('Invalid base64: non-canonical trailing bits.');
    }
    output[outOffset] = (v0 << 2) | (v1 >> 4);
    output[outOffset + 1] = ((v1 & 0x0f) << 4) | (v2 >> 2);
  }

  return output;
}

export function encodeBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';

  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_ENCODE_CHUNK_BYTES) {
    const end = Math.min(offset + BASE64_ENCODE_CHUNK_BYTES, bytes.byteLength);
    let binary = '';
    for (let index = offset; index < end; index += 1) {
      binary += String.fromCharCode(bytes[index]);
    }
    parts.push(btoa(binary));
  }

  return parts.join('');
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
