import { OutboundEmail, PrismaClient } from '@prisma/client';
import { rules } from '../rules';

/**
 * Delivery of the outbox. A row is the single source of truth for one mail:
 *
 *   pending ──claim──▶ sending ──SMTP 250──▶ sent
 *      ▲                  │
 *      └── 4xx / network ─┘ (attempts+1, next_attempt_at = now + backoff)
 *                         └── 5xx or attempts exhausted ──▶ failed (+ job_failures row)
 *
 * `claim` is one conditional UPDATE, so of several workers (or a BullMQ job racing the sweeper)
 * exactly one sends a given mail; a claim expires after the lease, so a worker killed mid-send
 * does not block the mail forever. The SMTP Message-ID is fixed per row, so even the one
 * unavoidable duplicate (crash after the server accepted, before `sent` was stored) carries the
 * same Message-ID and is recognisable as the same mail.
 */

export const OUTBOUND_MAX_ATTEMPTS = 10;
const LEASE_MS = 120_000;

export function outboundBackoffMs(attempts: number): number {
  return Math.min(5_000 * 2 ** Math.max(0, attempts - 1), 10 * 60_000);
}

export async function claimOutbound(prisma: PrismaClient, id: number): Promise<OutboundEmail | null> {
  const rows = await prisma.$queryRaw<{ id: number }[]>`
    UPDATE outbound_emails SET status = 'sending', locked_until = app_now() + make_interval(secs => ${LEASE_MS / 1000}), attempts = attempts + 1
    WHERE id = ${id} AND next_attempt_at <= app_now()
      AND (status = 'pending' OR (status = 'sending' AND locked_until < app_now()))
    RETURNING id`;
  if (rows.length === 0) return null;
  return prisma.outboundEmail.findUnique({ where: { id } });
}

export async function markOutboundSent(prisma: PrismaClient, id: number): Promise<void> {
  await prisma.$executeRaw`
    UPDATE outbound_emails SET status = 'sent', sent_at = app_now(), locked_until = NULL, last_error = NULL
    WHERE id = ${id} AND status = 'sending'`;
}

/** Temporary failure: back to pending with backoff; permanent or exhausted: failed and recorded. */
export async function markOutboundFailed(prisma: PrismaClient, mail: OutboundEmail, error: string, permanent: boolean): Promise<'retry' | 'failed'> {
  const exhausted = permanent || mail.attempts >= OUTBOUND_MAX_ATTEMPTS;
  if (exhausted) {
    await prisma.$transaction([
      prisma.$executeRaw`
        UPDATE outbound_emails SET status = 'failed', locked_until = NULL, last_error = ${error.slice(0, 2000)}
        WHERE id = ${mail.id} AND status = 'sending'`,
      prisma.jobFailure.create({
        data: {
          queue: 'outbound',
          jobName: 'send',
          jobKey: `outbound-${mail.id}`,
          payload: { outboundId: mail.id },
          error: error.slice(0, 2000),
          attempts: mail.attempts,
        },
      }),
    ]);
    return 'failed';
  }
  await prisma.$executeRaw`
    UPDATE outbound_emails SET status = 'pending', locked_until = NULL, last_error = ${error.slice(0, 2000)},
      next_attempt_at = app_now() + make_interval(secs => ${outboundBackoffMs(mail.attempts) / 1000})
    WHERE id = ${mail.id} AND status = 'sending'`;
  return 'retry';
}

/** Mails due for (re)delivery: pending and due, or stuck in `sending` past the lease. */
export async function dueOutbound(prisma: PrismaClient, limit = 500): Promise<{ id: number; nextAttemptAt: Date }[]> {
  const rows = await prisma.$queryRaw<{ id: number; next_attempt_at: Date }[]>`
    SELECT id, next_attempt_at FROM outbound_emails
    WHERE status IN ('pending', 'sending') AND next_attempt_at <= app_now()
      AND (status = 'pending' OR locked_until < app_now())
    ORDER BY next_attempt_at LIMIT ${limit}`;
  return rows.map((r) => ({ id: r.id, nextAttemptAt: r.next_attempt_at }));
}

export interface SmtpMail {
  from: string;
  to: string;
  subject: string;
  text: string;
  messageId: string;
  inReplyTo?: string;
  references?: string[];
  headers: Record<string, string>;
}

/** The SMTP message for an outbox row (automatic mails are marked so auto-responders stay quiet). */
export function smtpMailOf(mail: OutboundEmail): SmtpMail {
  const automatic = mail.kind !== 'reply';
  return {
    from: `Служба підтримки <${rules.supportAddress()}>`,
    to: mail.toAddress,
    subject: mail.subject,
    text: mail.textBody,
    messageId: mail.smtpMessageId,
    inReplyTo: mail.inReplyTo ?? undefined,
    references: mail.references.length ? mail.references : undefined,
    headers: {
      ...(automatic ? { 'Auto-Submitted': 'auto-generated' } : {}),
      ...(mail.ticketId ? { 'X-Helpdesk-Ticket': String(mail.ticketId) } : {}),
      'X-Helpdesk-Kind': mail.kind,
    },
  };
}
