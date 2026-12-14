import createClient from 'openapi-fetch';
import type { components, paths } from './schema';

export type Schemas = components['schemas'];
export type TicketSummary = Schemas['TicketSummary'];
export type TicketDetail = Schemas['TicketDetail'];
export type MessageView = Schemas['MessageView'];
export type EventView = Schemas['EventView'];
export type Me = Schemas['Me'];
export type AgentView = Schemas['AgentView'];
export type TeamView = Schemas['TeamView'];
export type ErrorEnvelope = Schemas['ErrorEnvelope'];

/** Typed client generated from the api's OpenAPI document (same origin: nginx routes /api). */
export const api = createClient<paths>({ baseUrl: '', credentials: 'include' });

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> | undefined,
    readonly requestId: string | undefined,
  ) {
    super(message);
  }

  /** Field errors from VALIDATION_FAILED: path → message. */
  fieldErrors(): Record<string, string> {
    const issues = (this.details?.issues ?? []) as { path: string; message: string }[];
    return Object.fromEntries(issues.map((i) => [i.path, i.message]));
  }
}

function isEnvelope(x: unknown): x is ErrorEnvelope {
  return typeof x === 'object' && x !== null && 'error' in x && typeof (x as ErrorEnvelope).error?.code === 'string';
}

/** Unwraps an openapi-fetch result: data, or an ApiError carrying the server's code and message. */
export async function unwrap<T>(p: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  let res: { data?: T; error?: unknown; response: Response };
  try {
    res = await p;
  } catch {
    throw new ApiError(0, 'NETWORK', 'Немає зв’язку з сервером. Спробуйте ще раз.', undefined, undefined);
  }
  if (res.error !== undefined || !res.response.ok) {
    const e = res.error;
    if (isEnvelope(e)) throw new ApiError(res.response.status, e.error.code, e.error.message, e.error.details as Record<string, unknown> | undefined, e.requestId);
    throw new ApiError(res.response.status, 'INTERNAL', 'Непередбачена відповідь сервера', undefined, undefined);
  }
  return res.data as T;
}

export function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.requestId && err.status >= 500 ? `${err.message} (${err.requestId})` : err.message;
  return 'Щось пішло не так';
}
