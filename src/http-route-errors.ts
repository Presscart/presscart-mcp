import { PresscartApiError } from './api.js';
import { OAuthSessionAuthError } from './oauth-http.js';
import { formatServerError } from './utils/errors.js';
import { isRecord } from './utils/is-record.js';

// The MCP route parses JSON with a 100 KB limit, which rejects larger bodies with this message.
export const BODY_TOO_LARGE_MESSAGE =
  'The request is larger than the 100 KB the MCP connection accepts. For a large file, ask the user to upload it in the Presscart dashboard instead.';
export const INVALID_JSON_MESSAGE = 'Invalid JSON request body';

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export type HttpRouteErrorHandlerOptions = {
  logRouteError: (request: Request, statusCode: number, error: unknown) => void;
  resourceMetadataUrl?: string;
};

export type ResponseHeadersInit = ConstructorParameters<typeof Headers>[0];

export function createJsonRpcErrorResponse(
  statusCode: number,
  code: number,
  message: string,
  headersInit?: ResponseHeadersInit,
): Response {
  const headers = new Headers(headersInit);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      error: { code, message },
      id: null,
    }),
    { status: statusCode, headers },
  );
}

export function createHttpRouteErrorResponse(
  request: Request,
  error: unknown,
  options: HttpRouteErrorHandlerOptions,
): Response {
  const statusCode = resolveErrorStatus(error);
  options.logRouteError(request, statusCode, error);

  const exposeMessage = error instanceof HttpError || error instanceof OAuthSessionAuthError;
  const headers = new Headers();
  if (error instanceof OAuthSessionAuthError && options.resourceMetadataUrl !== undefined) {
    headers.set(
      'WWW-Authenticate',
      `Bearer error="invalid_token", error_description="${formatQuotedParam(error.message)}", resource_metadata="${formatQuotedParam(options.resourceMetadataUrl)}"`,
    );
  }

  const jsonParseError = isJsonParseError(error);
  const code = jsonParseError ? -32700 : -32000;
  const message = jsonParseError
    ? INVALID_JSON_MESSAGE
    : isBodyTooLarge(error)
      ? BODY_TOO_LARGE_MESSAGE
      : formatServerError(error, { exposeMessage });

  return createJsonRpcErrorResponse(statusCode, code, message, headers);
}

export function createHttpRouteErrorHandler(
  options: HttpRouteErrorHandlerOptions,
): (request: Request, error: unknown) => Response {
  return (request, error) => createHttpRouteErrorResponse(request, error, options);
}

function isBodyTooLarge(error: unknown) {
  return isRecord(error) && error.type === 'entity.too.large';
}

function isJsonParseError(error: unknown) {
  if (isRecord(error) && error.type === 'entity.parse.failed') return true;
  return error instanceof SyntaxError && isRecord(error) && error.status === 400;
}

function formatQuotedParam(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function resolveErrorStatus(error: unknown) {
  if (error instanceof HttpError) return error.statusCode;
  if (isBodyTooLarge(error)) return 413;
  if (isJsonParseError(error)) return 400;
  if (error instanceof OAuthSessionAuthError) return error.statusCode;
  if (error instanceof PresscartApiError && (error.status === 401 || error.status === 403)) {
    return 401;
  }
  return 500;
}
