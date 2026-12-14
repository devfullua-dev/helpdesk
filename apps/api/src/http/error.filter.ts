import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { AppError, Prisma } from '@helpdesk/core';
import type { ErrorCode } from '@helpdesk/shared';
import type { Request, Response } from 'express';
import { requestIdOf } from './request-id';

interface Mapped {
  status: number;
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

const BY_STATUS: Record<number, [ErrorCode, string]> = {
  400: ['VALIDATION_FAILED', 'Некоректний запит'],
  401: ['UNAUTHENTICATED', 'Потрібно увійти'],
  403: ['FORBIDDEN', 'Недостатньо прав'],
  404: ['NOT_FOUND', 'Не знайдено'],
  405: ['NOT_FOUND', 'Метод не підтримується'],
  409: ['CONFLICT', 'Конфлікт стану'],
  413: ['PAYLOAD_TOO_LARGE', 'Занадто великий запит'],
  415: ['VALIDATION_FAILED', 'Непідтримуваний формат тіла запиту'],
  429: ['RATE_LIMITED', 'Забагато запитів'],
};

/**
 * Every error leaves the api in one envelope `{ error: { code, message, details? }, requestId }`.
 * Domain errors keep their code; framework/body-parser/Prisma errors are mapped; anything else is
 * logged with the request id and answered as INTERNAL without internals.
 */
export function mapError(err: unknown): Mapped {
  if (err instanceof AppError) return { status: err.status, code: err.code, message: err.message, details: err.details };
  if (err instanceof HttpException) {
    const status = err.getStatus();
    const [code, message] = BY_STATUS[status] ?? ['INTERNAL', 'Помилка запиту'];
    return { status, code, message: status === 404 ? 'Ресурс не знайдено' : message };
  }
  const anyErr = err as { type?: string; status?: number; statusCode?: number };
  if (anyErr?.type === 'entity.parse.failed') return { status: 400, code: 'VALIDATION_FAILED', message: 'Тіло запиту — некоректний JSON' };
  if (anyErr?.type === 'entity.too.large') return { status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'Занадто великий запит' };
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2025') return { status: 404, code: 'NOT_FOUND', message: 'Не знайдено' };
    if (err.code === 'P2002') return { status: 409, code: 'DUPLICATE', message: 'Такий запис уже існує' };
    if (err.code === 'P2003') return { status: 400, code: 'VALIDATION_FAILED', message: 'Посилання на неіснуючий запис' };
  }
  if (err instanceof Error && err.message.includes('users_open_count_range')) {
    return { status: 409, code: 'AGENT_AT_CAPACITY', message: 'Досягнуто ліміт одночасних тікетів' };
  }
  const status = anyErr?.status ?? anyErr?.statusCode;
  if (typeof status === 'number' && BY_STATUS[status]) {
    const [code, message] = BY_STATUS[status];
    return { status, code, message };
  }
  return { status: 500, code: 'INTERNAL', message: 'Непередбачена помилка сервера. Повідомте ідентифікатор запиту.' };
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger('error');

  catch(err: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') throw err;
    const res = host.switchToHttp().getResponse<Response>();
    const req = host.switchToHttp().getRequest<Request>();
    const mapped = mapError(err);
    const requestId = requestIdOf(req, res);
    if (mapped.status >= 500) this.log.error(`${requestId} ${req.method} ${req.url}: ${(err as Error)?.stack ?? String(err)}`);
    if (res.headersSent) return;
    res.status(mapped.status).json({
      error: { code: mapped.code, message: mapped.message, ...(mapped.details ? { details: mapped.details } : {}) },
      requestId,
    });
  }
}
