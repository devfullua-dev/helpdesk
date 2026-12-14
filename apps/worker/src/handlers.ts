import {
  assignQueued,
  autocloseTicket,
  claimOutbound,
  inTx,
  markInboundFailed,
  markOutboundFailed,
  markOutboundSent,
  processInbound,
  releaseReply,
  runSlaTick,
  smtpMailOf,
} from '@helpdesk/core';
import type { Runtime } from './runtime';

/**
 * Job handlers. Each takes ids only, re-reads the state from Postgres and acts through a conditional
 * update or under a row lock — running one twice, or from two workers at once, changes nothing the
 * second time. They are shared by BullMQ processors and the DB sweeper.
 */
export class Handlers {
  constructor(private readonly rt: Runtime) {}

  async inbound(inboundId: number): Promise<string> {
    try {
      const { value, effects } = await inTx(this.rt.prisma, (ctx) => processInbound(ctx, inboundId));
      await this.rt.publish(effects);
      return value.outcome;
    } catch (err) {
      await markInboundFailed(this.rt.prisma, inboundId, (err as Error).message).catch(() => undefined);
      throw err;
    }
  }

  async release(messageId: number): Promise<boolean> {
    const { value, effects } = await inTx(this.rt.prisma, (ctx) => releaseReply(ctx, messageId));
    await this.rt.publish(effects);
    return value.released;
  }

  async sla(ticketId: number): Promise<void> {
    await this.rt.publish(await runSlaTick(this.rt.prisma, ticketId));
  }

  async assign(teamId: number): Promise<number> {
    const { assigned, effects } = await assignQueued(this.rt.prisma, teamId);
    await this.rt.publish(effects);
    return assigned;
  }

  async autoclose(ticketId: number): Promise<boolean> {
    const { value, effects } = await inTx(this.rt.prisma, (ctx) => autocloseTicket(ctx, ticketId));
    await this.rt.publish(effects);
    return value;
  }

  /**
   * Sends one outbox mail if this worker wins the claim. SMTP 4xx / network errors are retried with
   * backoff (the outbox row is the retry state, so retries survive FLUSHALL); 5xx is final.
   */
  async outbound(outboundId: number): Promise<'sent' | 'retry' | 'failed' | 'skipped'> {
    const mail = await claimOutbound(this.rt.prisma, outboundId);
    if (!mail) return 'skipped';
    try {
      const m = smtpMailOf(mail);
      await this.rt.smtp.sendMail({
        from: m.from,
        to: m.to,
        subject: m.subject,
        text: m.text,
        messageId: m.messageId,
        inReplyTo: m.inReplyTo,
        references: m.references,
        headers: m.headers,
      });
      await markOutboundSent(this.rt.prisma, mail.id);
      return 'sent';
    } catch (err) {
      const code = (err as { responseCode?: number }).responseCode;
      const permanent = typeof code === 'number' && code >= 500;
      const outcome = await markOutboundFailed(this.rt.prisma, mail, `${code ?? ''} ${(err as Error).message}`.trim(), permanent);
      if (outcome === 'retry') {
        const next = await this.rt.prisma.outboundEmail.findUnique({ where: { id: mail.id }, select: { nextAttemptAt: true } });
        if (next) await this.rt.enqueue([{ queue: 'outbound', name: 'send', jobId: `outbound-${mail.id}-a${mail.attempts}`, data: { outboundId: mail.id }, runAt: next.nextAttemptAt }]);
      }
      return outcome;
    }
  }
}
