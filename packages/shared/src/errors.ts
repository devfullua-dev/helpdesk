/**
 * Error codes shared by api (responses), worker (job failures) and web (form/field messages).
 * Every API error has the same shape: `{ error: { code, message, details? }, requestId }`.
 */
export const ERROR_CODES = [
  'VALIDATION_FAILED',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'RATE_LIMITED',
  'PAYLOAD_TOO_LARGE',
  'INTERNAL',
  // domain rules
  'INVALID_TRANSITION',
  'AGENT_AT_CAPACITY',
  'AGENT_NOT_ON_SHIFT',
  'AGENT_NOT_IN_TEAM',
  'ALREADY_ASSIGNED',
  'TICKET_HAS_NEW_MESSAGES',
  'ALREADY_SENT',
  'MERGE_NOT_ALLOWED',
  'TICKET_MERGED',
  'LINK_EXPIRED',
  'SURVEY_EXPIRED',
  'DUPLICATE',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface FieldIssue {
  path: string;
  message: string;
}

export interface ApiErrorBody {
  error: { code: ErrorCode; message: string; details?: { issues?: FieldIssue[] } & Record<string, unknown> };
  requestId: string;
}

export function isApiErrorBody(value: unknown): value is ApiErrorBody {
  if (typeof value !== 'object' || value === null) return false;
  const err = (value as { error?: unknown }).error;
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as { code?: unknown }).code === 'string' &&
    typeof (err as { message?: unknown }).message === 'string'
  );
}
