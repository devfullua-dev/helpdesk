import { PipeTransform } from '@nestjs/common';
import { AppError } from '@helpdesk/core';
import { z } from 'zod';

export function zodIssues(error: z.ZodError): { path: string; message: string }[] {
  return error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }));
}

/** Validates and normalises input with a Zod schema; failure → 400 VALIDATION_FAILED with field issues. */
export class ZodPipe<T extends z.ZodType> implements PipeTransform<unknown, z.output<T>> {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.output<T> {
    const res = this.schema.safeParse(value ?? {});
    if (!res.success) {
      throw new AppError('VALIDATION_FAILED', 400, 'Перевірте введені дані', { issues: zodIssues(res.error) });
    }
    return res.data;
  }
}

export const zp = <T extends z.ZodType>(schema: T) => new ZodPipe(schema);

/** Positive integer path parameter. */
export const IdPipe = new ZodPipe(z.coerce.number().int().positive().max(2_147_483_647));
