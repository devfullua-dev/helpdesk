import { PrismaClient } from '@prisma/client';
import { Ctx } from './db';
import { newToken, sha256 } from './crypto';
import { AppError } from './errors';
import { rules } from './rules';

/** Creates a magic link for one ticket; returns the raw token (only its hash is stored). */
export async function createAccessToken(ctx: Ctx, ticketId: number): Promise<string> {
  const token = newToken();
  await ctx.tx.accessToken.create({
    data: {
      ticketId,
      tokenHash: token.hash,
      createdAt: ctx.now,
      expiresAt: new Date(ctx.now.getTime() + rules.magicLinkTtlMs()),
    },
  });
  return token.raw;
}

export function ticketLink(rawToken: string): string {
  return `${rules.publicUrl()}/t/${rawToken}`;
}

/**
 * Resolves a magic link to its ticket. Fails for unknown, expired or revoked links and for a ticket
 * that was merged into another one (the link of a duplicate stops working).
 */
export async function resolveAccessToken(prisma: PrismaClient, raw: string): Promise<{ ticketId: number; customerId: number }> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(raw)) throw new AppError('NOT_FOUND', 404, 'Посилання недійсне');
  const rows = await prisma.$queryRaw<
    { ticket_id: number; customer_id: number; expired: boolean; revoked: boolean; merged_into_id: number | null }[]
  >`
    SELECT a.ticket_id, t.customer_id, a.expires_at <= app_now() AS expired, a.revoked_at IS NOT NULL AS revoked, t.merged_into_id
    FROM access_tokens a JOIN tickets t ON t.id = a.ticket_id
    WHERE a.token_hash = ${sha256(raw)}`;
  const row = rows[0];
  if (!row) throw new AppError('NOT_FOUND', 404, 'Посилання недійсне');
  if (row.merged_into_id !== null) {
    throw new AppError('TICKET_MERGED', 410, 'Звернення об’єднано з іншим; відкрийте посилання з нового листа');
  }
  if (row.revoked) throw new AppError('LINK_EXPIRED', 410, 'Посилання більше не діє');
  if (row.expired) throw new AppError('LINK_EXPIRED', 410, 'Термін дії посилання минув');
  return { ticketId: row.ticket_id, customerId: row.customer_id };
}
