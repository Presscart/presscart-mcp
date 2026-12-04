import { Buffer } from 'node:buffer';

export const ACCEPTED_UPLOAD_MIME_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/pdf',
] as const;

const ACCEPTED_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'doc', 'docx', 'pdf']);
const EXTENSION_TO_MIME_TYPES: Record<string, ReadonlySet<string>> = {
  jpg: new Set(['image/jpeg', 'image/jpg']),
  jpeg: new Set(['image/jpeg', 'image/jpg']),
  png: new Set(['image/png']),
  pdf: new Set(['application/pdf']),
  doc: new Set(['application/msword']),
  docx: new Set(['application/vnd.openxmlformats-officedocument.wordprocessingml.document']),
};
const QUESTIONNAIRE_MIME_TYPES = new Set([
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/pdf',
]);
const MAX_UPLOAD_FILES = 5;
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const DATA_URL_BASE64_PREFIX = /^data:[^;,]+(?:;[^;,=]+=[^;,]+)*;base64,/i;
const STRICT_BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const UNSAFE_FILE_NAME_PATTERN = /[/\\\u0000-\u001f\u007f]|\.\./;

export type UploadFileInput = {
  file_name: string;
  mime_type: (typeof ACCEPTED_UPLOAD_MIME_TYPES)[number];
  content_base64: string;
};

export function buildUploadFormData(files: UploadFileInput[], folderId?: string) {
  if (!files.length) throw new Error('At least one file is required.');
  if (files.length > MAX_UPLOAD_FILES) throw new Error(`Cannot upload more than ${MAX_UPLOAD_FILES} files.`);

  const formData = new FormData();

  for (const file of files) {
    assertSafeFileName(file.file_name);
    const bytes = decodeBase64File(file.content_base64);
    validateUploadFile(file, bytes.byteLength);
    formData.append('files', new File([bytes], file.file_name, { type: file.mime_type }));
  }

  if (folderId) {
    formData.append('folder_id', folderId);
  }

  return formData;
}

export function assertQuestionnaireFile(fileName: string, mimeType: string) {
  assertSafeFileName(fileName);
  const extension = getExtension(fileName);
  if (
    !QUESTIONNAIRE_MIME_TYPES.has(mimeType) ||
    !['doc', 'docx', 'pdf'].includes(extension) ||
    !EXTENSION_TO_MIME_TYPES[extension]?.has(mimeType)
  ) {
    throw new Error('Questionnaire uploads only support PDF, DOC, and DOCX files.');
  }
}

export function assertGoogleDocUrl(url: string) {
  if (CONTROL_CHAR_PATTERN.test(url)) {
    throw new Error('google_doc_url must be a valid URL.');
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('google_doc_url must be a valid URL.');
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'docs.google.com' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== ''
  ) {
    throw new Error('google_doc_url must be an HTTPS Google Docs URL.');
  }
}

function assertSafeFileName(fileName: string) {
  if (fileName.trim().length === 0 || UNSAFE_FILE_NAME_PATTERN.test(fileName)) {
    throw new Error('Invalid file_name. Must not contain path separators, "..", or control characters.');
  }
}

function validateUploadFile(file: UploadFileInput, size: number) {
  const extension = getExtension(file.file_name);
  if (!ACCEPTED_EXTENSIONS.has(extension)) {
    throw new Error('Unsupported file extension. Use JPG, JPEG, PNG, PDF, DOC, or DOCX.');
  }

  if (!ACCEPTED_UPLOAD_MIME_TYPES.includes(file.mime_type)) {
    throw new Error('Unsupported file MIME type. Use JPG, JPEG, PNG, PDF, DOC, or DOCX.');
  }

  if (!EXTENSION_TO_MIME_TYPES[extension]?.has(file.mime_type)) {
    throw new Error(`File extension .${extension} does not match MIME type ${file.mime_type}.`);
  }

  const maxBytes = file.mime_type.startsWith('image/') ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES;
  if (size > maxBytes) {
    const maxMb = maxBytes / (1024 * 1024);
    throw new Error(`${file.file_name} exceeds the ${maxMb}MB upload limit.`);
  }
}

function decodeBase64File(contentBase64: string) {
  const trimmed = contentBase64.trim();
  let payload: string;

  if (/^data:/i.test(trimmed)) {
    const match = DATA_URL_BASE64_PREFIX.exec(trimmed);
    if (!match) {
      throw new Error('content_base64 data URL must include a valid ;base64, prefix.');
    }
    payload = trimmed.slice(match[0].length);
  } else {
    payload = trimmed;
  }

  const compact = payload.replace(/[ \t\r\n]+/g, '');
  if (!compact) {
    throw new Error('content_base64 must contain file data.');
  }

  if (!STRICT_BASE64_PATTERN.test(compact)) {
    throw new Error('content_base64 must be valid base64.');
  }

  const bytes = Buffer.from(compact, 'base64');

  if (!bytes.length) {
    throw new Error('content_base64 must contain file data.');
  }

  return bytes;
}

function getExtension(fileName: string) {
  const idx = fileName.lastIndexOf('.');
  return idx > 0 ? fileName.slice(idx + 1).toLowerCase() : '';
}
