import { PrismaClient } from '@prisma/client';
import { sha256 } from './crypto';
import { AppError } from './errors';

export interface SurveyView {
  ticketId: number;
  rating: number | null;
  comment: string | null;
  expiresAt: Date;
}

async function findSurvey(prisma: PrismaClient, raw: string) {
  const rows = await prisma.$queryRaw<{ id: number; ticket_id: number; rating: number | null; comment: string | null; expires_at: Date; expired: boolean }[]>`
    SELECT id, ticket_id, rating, comment, expires_at, expires_at <= app_now() AS expired FROM surveys WHERE token_hash = ${sha256(raw)}`;
  const row = rows[0];
  if (!row) throw new AppError('NOT_FOUND', 404, 'Опитування не знайдено');
  return row;
}

export async function getSurvey(prisma: PrismaClient, raw: string): Promise<SurveyView & { expired: boolean }> {
  const s = await findSurvey(prisma, raw);
  return { ticketId: s.ticket_id, rating: s.rating, comment: s.comment, expiresAt: s.expires_at, expired: s.expired };
}

/** Rate 1–5 with a comment; may be changed until the link expires (7 days by default). */
export async function answerSurvey(prisma: PrismaClient, raw: string, rating: number, comment: string | null): Promise<SurveyView> {
  const s = await findSurvey(prisma, raw);
  const rows = await prisma.$queryRaw<{ ticket_id: number; rating: number; comment: string | null; expires_at: Date }[]>`
    UPDATE surveys SET rating = ${rating}, comment = ${comment}, answered_at = app_now()
    WHERE id = ${s.id} AND expires_at > app_now()
    RETURNING ticket_id, rating, comment, expires_at`;
  const row = rows[0];
  if (!row) throw new AppError('SURVEY_EXPIRED', 410, 'Термін дії опитування минув');
  return { ticketId: row.ticket_id, rating: row.rating, comment: row.comment, expiresAt: row.expires_at };
}
