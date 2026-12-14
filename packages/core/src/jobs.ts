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
}

export const jobs = {
  processInbound: (inboundId: number): JobSpec => ({ queue: 'inbound', name: 'process', jobId: `inbound-${inboundId}`, data: { inboundId } }),
  sendOutbound: (outboundId: number): JobSpec => ({ queue: 'outbound', name: 'send', jobId: `outbound-${outboundId}`, data: { outboundId } }),
  releaseReply: (messageId: number, at: Date): JobSpec => ({ queue: 'release', name: 'release', jobId: `release-${messageId}`, data: { messageId }, runAt: at }),
  slaTick: (ticketId: number, at: Date): JobSpec => ({ queue: 'sla', name: 'tick', jobId: `sla-${ticketId}-${at.getTime()}`, data: { ticketId }, runAt: at }),
  autoclose: (ticketId: number, at: Date): JobSpec => ({ queue: 'autoclose', name: 'close', jobId: `autoclose-${ticketId}-${at.getTime()}`, data: { ticketId }, runAt: at }),
  /**
   * Assignment runs are coalesced per team and quarter-second: a burst of 500 new tickets becomes a
   * handful of runs; a run that starts after the last ticket was committed always sees it.
   */
  assign: (teamId: number, nowMs = Date.now()): JobSpec => ({ queue: 'assign', name: 'assign', jobId: `assign-${teamId}-${Math.floor(nowMs / 250)}`, data: { teamId } }),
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
