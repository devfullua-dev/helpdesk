import type { ErrorCode } from '@helpdesk/shared';

/** Domain error: the api maps it 1:1 onto the common error envelope. */
export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const notFound = (what: string) => new AppError('NOT_FOUND', 404, `${what} не знайдено`);
export const forbidden = (message = 'Недостатньо прав') => new AppError('FORBIDDEN', 403, message);
