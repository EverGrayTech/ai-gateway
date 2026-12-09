import type { NormalizedErrorResponse } from '../contracts/api.js';
import { redactText, redactValue } from './redaction.js';

/** Stable error codes callers can switch on. */
export type AiGatewayErrorCode =
  | 'request-invalid'
  | 'policy-rejected'
  | 'token-invalid'
  | 'rate-limited'
  | 'upstream-provider-failed'
  | 'internal-error';

export type AiGatewayErrorCategory = NormalizedErrorResponse['category'];

const STABLE_CODES: readonly AiGatewayErrorCode[] = [
  'request-invalid',
  'policy-rejected',
  'token-invalid',
  'rate-limited',
  'upstream-provider-failed',
  'internal-error',
];

const CODE_BY_CATEGORY: Readonly<Record<AiGatewayErrorCategory, AiGatewayErrorCode>> = {
  validation: 'request-invalid',
  authentication: 'token-invalid',
  policy: 'policy-rejected',
  'rate-limit': 'rate-limited',
  provider: 'upstream-provider-failed',
  internal: 'internal-error',
};

/**
 * Maps a raw gateway code (which may be more specific, such as `request-invalid-shape` or
 * `token-missing`) to one of the stable client codes.
 */
export const toStableErrorCode = (gatewayCode: string, category: unknown): AiGatewayErrorCode => {
  if ((STABLE_CODES as readonly string[]).includes(gatewayCode)) {
    return gatewayCode as AiGatewayErrorCode;
  }

  if (typeof category === 'string' && category in CODE_BY_CATEGORY) {
    return CODE_BY_CATEGORY[category as AiGatewayErrorCategory];
  }

  return 'internal-error';
};

export interface AiGatewayErrorInit {
  code: AiGatewayErrorCode;
  gatewayCode: string;
  category: AiGatewayErrorCategory;
  status: number;
  message: string;
  retryable: boolean;
  requestId?: string;
  retryAfterSeconds?: number;
  details?: Readonly<Record<string, unknown>>;
}

/** The gateway answered with a structured error response. */
export class AiGatewayError extends Error {
  /** Stable code to switch on. */
  readonly code: AiGatewayErrorCode;
  /** The exact code the gateway returned, which may be more specific than `code`. */
  readonly gatewayCode: string;
  readonly category: AiGatewayErrorCategory;
  readonly status: number;
  readonly retryable: boolean;
  readonly requestId?: string;
  /** Seconds to wait before retrying, when the gateway reports it (rate limits). */
  readonly retryAfterSeconds?: number;
  readonly details?: Readonly<Record<string, unknown>>;

  public constructor(init: AiGatewayErrorInit) {
    super(init.message);
    this.name = 'AiGatewayError';
    this.code = init.code;
    this.gatewayCode = init.gatewayCode;
    this.category = init.category;
    this.status = init.status;
    this.retryable = init.retryable;
    this.requestId = init.requestId;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.details = init.details;
  }

  public toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      gatewayCode: this.gatewayCode,
      category: this.category,
      status: this.status,
      message: this.message,
      retryable: this.retryable,
      requestId: this.requestId,
      retryAfterSeconds: this.retryAfterSeconds,
      details: this.details,
    };
  }
}

/**
 * - `network`: the request never got a readable response. In a browser this is what a CORS
 *   rejection (page origin not in `AI_GATEWAY_ALLOWED_ORIGINS`) looks like, as well as DNS,
 *   offline, and TLS failures. Browsers do not let scripts tell these apart.
 * - `unexpected-response`: a response arrived but was not a gateway response (for example a
 *   platform error page, or a malformed body).
 * - `stream-interrupted`: a streaming response broke off before it completed.
 */
export type AiGatewayNetworkErrorReason = 'network' | 'unexpected-response' | 'stream-interrupted';

/** The gateway could not be reached, or did not answer with a gateway response. */
export class AiGatewayNetworkError extends Error {
  readonly reason: AiGatewayNetworkErrorReason;
  /** HTTP status, when a response was received. */
  readonly status?: number;

  public constructor(reason: AiGatewayNetworkErrorReason, message: string, status?: number) {
    super(message);
    this.name = 'AiGatewayNetworkError';
    this.reason = reason;
    this.status = status;
  }

  public toJSON(): Record<string, unknown> {
    return { name: this.name, reason: this.reason, status: this.status, message: this.message };
  }
}

export const isGatewayErrorBody = (value: unknown): value is NormalizedErrorResponse => {
  if (value === null || typeof value !== 'object') {
    return false;
  }

  const body = value as Partial<NormalizedErrorResponse>;
  return body.ok === false && typeof body.code === 'string' && typeof body.message === 'string';
};

const readRetryAfterSeconds = (
  details: Readonly<Record<string, unknown>> | undefined,
  retryAfterHeader: string | null,
): number | undefined => {
  const fromDetails = details?.retryAfterSeconds;
  if (typeof fromDetails === 'number' && Number.isFinite(fromDetails) && fromDetails >= 0) {
    return fromDetails;
  }

  const fromHeader = retryAfterHeader === null ? Number.NaN : Number(retryAfterHeader);
  return Number.isFinite(fromHeader) && fromHeader >= 0 ? fromHeader : undefined;
};

/** Builds a typed error from a structured gateway error body, scrubbing the given secrets. */
export const createGatewayError = (
  body: NormalizedErrorResponse,
  httpStatus: number,
  secrets: readonly (string | undefined)[],
  retryAfterHeader: string | null = null,
): AiGatewayError => {
  const details =
    body.details && typeof body.details === 'object'
      ? (redactValue(body.details, secrets) as Readonly<Record<string, unknown>>)
      : undefined;
  const category =
    typeof body.category === 'string' && body.category in CODE_BY_CATEGORY
      ? body.category
      : 'internal';

  return new AiGatewayError({
    code: toStableErrorCode(body.code, body.category),
    gatewayCode: body.code,
    category,
    status: typeof body.status === 'number' ? body.status : httpStatus,
    message: redactText(body.message, secrets),
    retryable: body.retryable === true,
    requestId: typeof body.requestId === 'string' ? body.requestId : undefined,
    retryAfterSeconds: readRetryAfterSeconds(details, retryAfterHeader),
    details,
  });
};
