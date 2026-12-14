import { Priority } from '@prisma/client';
import { Language, LANGUAGES } from '@helpdesk/shared';
import { Tx } from './db';

/**
 * Language of a message by script and characteristic letters. Deterministic and dependency-free,
 * good enough to route between the four supported languages.
 */
export function detectLanguage(text: string): Language | null {
  const sample = text.slice(0, 4000).toLowerCase();
  const cyr = (sample.match(/[а-яёіїєґ]/g) ?? []).length;
  const lat = (sample.match(/[a-ząćęłńóśźż]/g) ?? []).length;
  if (cyr === 0 && lat === 0) return null;
  if (cyr > lat) {
    const uk = (sample.match(/[іїєґ]/g) ?? []).length;
    const ru = (sample.match(/[ыэъё]/g) ?? []).length;
    return ru > uk ? 'ru' : 'uk';
  }
  return (sample.match(/[ąćęłńśźż]/g) ?? []).length > 0 ? 'pl' : 'en';
}

export function normalizeLanguage(value: string | null | undefined): Language | null {
  return value && (LANGUAGES as readonly string[]).includes(value) ? (value as Language) : null;
}

export interface RouteInput {
  toAddress: string | null;
  subject: string;
  language: Language;
}

export interface Route {
  teamId: number;
  priority: Priority;
  ruleId: number | null;
}

/**
 * First enabled rule (by position) whose every set condition matches wins: recipient address,
 * any of the subject keywords (case-insensitive), language. No match → the team whose default
 * language is the ticket's, else the first team.
 */
export async function route(tx: Tx, input: RouteInput): Promise<Route> {
  const rules = await tx.routingRule.findMany({ where: { enabled: true }, orderBy: [{ position: 'asc' }, { id: 'asc' }] });
  const subject = input.subject.toLowerCase();
  const to = input.toAddress?.toLowerCase() ?? null;
  for (const r of rules) {
    if (r.toAddress && r.toAddress.toLowerCase() !== to) continue;
    if (r.subjectKeywords.length > 0 && !r.subjectKeywords.some((k) => subject.includes(k.toLowerCase()))) continue;
    if (r.language && r.language !== input.language) continue;
    return { teamId: r.teamId, priority: r.priority ?? 'normal', ruleId: r.id };
  }
  const byLang = await tx.team.findFirst({ where: { defaultLanguage: input.language }, orderBy: { id: 'asc' } });
  const team = byLang ?? (await tx.team.findFirst({ orderBy: { id: 'asc' } }));
  if (!team) throw new Error('No teams configured');
  return { teamId: team.id, priority: 'normal', ruleId: null };
}
