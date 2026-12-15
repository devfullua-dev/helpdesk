import { Prisma, PrismaClient } from '@prisma/client';
import { Effects } from './effects';

/**
 * Background job contract shared by producers (api, worker) and consumers (worker).
 * Every job is a *hint*: the state it acts on lives in Postgres, handlers are idempotent, and the
 * worker's sweeper re-discovers anything a lost job (FLUSHALL, crash) would have done.
 * Job ids are deterministic, so the same fact enqueued twice (two api copies, retries) is one job.
 */
export const QUEUES = {
  inbound: 'inbound',
  outbound: 'outbound',
  release: 'release',
  sla: 'sla',
  assign: 'assign',
  autoclose: 'autoclose',
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export interface JobSpec {
  queue: QueueName;
  name: string;
  jobId: string;
  data: Record<string, number>;
  /** absolute app-clock instant; the producer turns it into a delay */
  runAt?: Date;
  /** relative delay in real milliseconds (when there is no runAt) */
  delayMs?: number;
}

/** BullMQ delay of a job: `runAt` is measured against the app clock (`appNowMs`), `delayMs` is real time. */
export function jobDelayMs(spec: JobSpec, appNowMs: number): number {
  if (spec.runAt) return Math.max(0, spec.runAt.getTime() - appNowMs);
  return Math.max(0, spec.delayMs ?? 0);
}

export const ASSIGN_BUCKET_MS = 250;

export const jobs = {
  processInbound: (inboundId: number): JobSpec => ({ queue: 'inbound', name: 'process', jobId: `inbound-${inboundId}`, data: { inboundId } }),
  sendOutbound: (outboundId: number): JobSpec => ({ queue: 'outbound', name: 'send', jobId: `outbound-${outboundId}`, data: { outboundId } }),
  releaseReply: (messageId: number, at: Date): JobSpec => ({ queue: 'release', name: 'release', jobId: `release-${messageId}`, data: { messageId }, runAt: at }),
  slaTick: (ticketId: number, at: Date): JobSpec => ({ queue: 'sla', name: 'tick', jobId: `sla-${ticketId}-${at.getTime()}`, data: { ticketId }, runAt: at }),
  autoclose: (ticketId: number, at: Date): JobSpec => ({ queue: 'autoclose', name: 'close', jobId: `autoclose-${ticketId}-${at.getTime()}`, data: { ticketId }, runAt: at }),
  /**
   * Assignment runs are coalesced per team and quarter-second: a burst of 500 new tickets becomes a
   * handful of runs. The run of a quarter starts only when that quarter is over, so every ticket
   * committed before its job was enqueued (in the same quarter) is already visible to it — an
   * enqueue never lands on a run that is already going or done (BullMQ ignores an existing jobId).
   */
  assign: (teamId: number, nowMs = Date.now()): JobSpec => {
    const bucket = Math.floor(nowMs / ASSIGN_BUCKET_MS);
    return { queue: 'assign', name: 'assign', jobId: `assign-${teamId}-${bucket}`, data: { teamId }, delayMs: (bucket + 1) * ASSIGN_BUCKET_MS - nowMs };
  },
};

/** Retries with exponential backoff; exhausted jobs are recorded in job_failures by the worker. Tunable for tests. */
export function jobOptions() {
  return {
    attempts: Number(process.env.JOB_ATTEMPTS ?? 8),
    backoff: { type: 'exponential' as const, delay: Number(process.env.JOB_BACKOFF_MS ?? 1_000) },
    removeOnComplete: { count: 1_000 },
    removeOnFail: { count: 5_000 },
  };
}

/** Jobs implied by the effects of a committed transaction. */
export function jobsFromEffects(effects: Effects): JobSpec[] {
  const out: JobSpec[] = [];
  effects.outbound.forEach((id) => out.push(jobs.sendOutbound(id)));
  effects.replyReleases.forEach((r) => out.push(jobs.releaseReply(r.messageId, r.at)));
  const sla = new Map<number, Date>();
  effects.slaTimers.forEach((t) => sla.set(t.ticketId, t.at)); // the last computed instant per ticket wins
  sla.forEach((at, ticketId) => out.push(jobs.slaTick(ticketId, at)));
  effects.autocloses.forEach((a) => out.push(jobs.autoclose(a.ticketId, a.at)));
  effects.assignTeams.forEach((teamId) => out.push(jobs.assign(teamId)));
  return out;
}

export interface JobFailureInput {
  queue: string;
  jobName: string;
  /** canonical key of the work (`inbound-12`), the same for BullMQ, the sweeper and admin retries */
  jobKey: string;
  payload: unknown;
  error: string;
  attempts: number;
}

/** `inbound-12-retry-1700000000000` → `inbound-12`: an admin retry is the same work as the original. */
export function canonicalJobKey(jobId: string): string {
  return jobId.replace(/(-retry-\d+|-a\d+)+$/, '');
}

/**
 * Lists a job that ran out of attempts for the administrator — once: while an unresolved entry for
 * the same work exists, another failure report (BullMQ and the row's own counter both report
 * inbound mail) adds nothing.
 */
export async function recordJobFailure(db: PrismaClient | Prisma.TransactionClient, f: JobFailureInput): Promise<boolean> {
  const n = await db.$executeRaw`
    INSERT INTO job_failures (queue, job_name, job_key, payload, error, attempts, failed_at)
    SELECT ${f.queue}, ${f.jobName}, ${f.jobKey}, ${JSON.stringify(f.payload ?? {})}::jsonb, ${f.error.slice(0, 4000)}, ${f.attempts}, app_now()
    WHERE NOT EXISTS (SELECT 1 FROM job_failures WHERE queue = ${f.queue} AND job_key = ${f.jobKey} AND resolved_at IS NULL)`;
  return n > 0;
}
