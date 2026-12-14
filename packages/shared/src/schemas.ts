import { z } from 'zod';
import { isValidTimeZone, parseHm } from './calendar';
import { LANGUAGES, PRIORITIES, TICKET_STATUSES } from './enums';

/**
 * Input schemas (API bodies and queries, web forms). Messages are user-facing (Ukrainian);
 * the api turns a failed parse into `VALIDATION_FAILED` with one issue per field path.
 */

export const MAX_ATTACHMENTS_BYTES = 10 * 1024 * 1024;

export const IdSchema = z.coerce.number().int('Має бути цілим числом').positive('Має бути додатним');
export const PrioritySchema = z.enum(PRIORITIES, { error: 'Невідомий пріоритет' });
export const TicketStatusSchema = z.enum(TICKET_STATUSES, { error: 'Невідомий статус' });
export const LanguageSchema = z.enum(LANGUAGES, { error: 'Непідтримувана мова' });
const EmailSchema = z.email('Некоректна адреса email').max(254).transform((v) => v.toLowerCase());
const text = (max: number, label: string) =>
  z.string({ error: `${label}: обов'язкове поле` }).trim().min(1, `${label}: обов'язкове поле`).max(max, `${label}: не довше ${max} символів`);

// ---------- auth

export const LoginSchema = z.object({
  email: EmailSchema,
  password: z.string().min(1, 'Введіть пароль').max(200),
});
export type LoginInput = z.infer<typeof LoginSchema>;

// ---------- customer

/** Web form "contact support". Attachments are sent as multipart files next to these fields. */
export const CreateTicketFormSchema = z.object({
  email: EmailSchema,
  name: z.string().trim().max(200).optional(),
  subject: text(250, 'Тема'),
  body: text(50_000, 'Текст'),
  language: LanguageSchema.optional(),
});
export type CreateTicketFormInput = z.infer<typeof CreateTicketFormSchema>;

export const CustomerReplySchema = z.object({ body: text(50_000, 'Текст') });
export type CustomerReplyInput = z.infer<typeof CustomerReplySchema>;

export const SurveyAnswerSchema = z.object({
  rating: z.coerce.number().int().min(1, 'Оцінка від 1 до 5').max(5, 'Оцінка від 1 до 5'),
  comment: z.string().trim().max(2_000, 'Не довше 2000 символів').optional(),
});
export type SurveyAnswerInput = z.infer<typeof SurveyAnswerSchema>;

// ---------- agent

export const AgentReplySchema = z.object({
  body: text(50_000, 'Текст'),
  /** `reply` goes to the customer by e-mail (after the undo window); `note` is internal. */
  kind: z.enum(['reply', 'note']),
  /**
   * Last message id the agent has seen. If the ticket got newer public messages, the api answers
   * 409 `TICKET_HAS_NEW_MESSAGES` unless `confirm` is true.
   */
  lastSeenMessageId: IdSchema.nullable(),
  confirm: z.boolean().default(false),
  /** Status to set together with the reply ("send and wait for the customer"). */
  setStatus: TicketStatusSchema.optional(),
});
export type AgentReplyInput = z.infer<typeof AgentReplySchema>;

export const ChangeStatusSchema = z.object({ status: TicketStatusSchema });
export const ChangePrioritySchema = z.object({ priority: PrioritySchema });
export const ChangeTeamSchema = z.object({ teamId: IdSchema });
export const TransferSchema = z.object({ agentId: IdSchema });
export const MergeSchema = z.object({ intoTicketId: IdSchema });
export const ShiftSchema = z.object({ onShift: z.boolean() });

export const QueueQuerySchema = z.object({
  scope: z.enum(['mine', 'team', 'unassigned']).default('mine'),
  teamId: IdSchema.optional(),
  status: TicketStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type QueueQuery = z.infer<typeof QueueQuerySchema>;

export const SearchQuerySchema = z.object({
  q: z.string().trim().min(2, 'Щонайменше 2 символи').max(200),
  status: TicketStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type SearchQuery = z.infer<typeof SearchQuerySchema>;

// ---------- lead

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Дата у форматі РРРР-ММ-ДД');

export const ReportQuerySchema = z
  .object({
    from: IsoDate,
    to: IsoDate,
    teamId: IdSchema.optional(),
    agentId: IdSchema.optional(),
  })
  .refine((v) => v.from <= v.to, { message: 'Початок періоду пізніше кінця', path: ['to'] });
export type ReportQuery = z.infer<typeof ReportQuerySchema>;

// ---------- admin

export const TimeRangeSchema = z
  .object({
    start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Час у форматі ГГ:ХХ'),
    end: z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'Час у форматі ГГ:ХХ'),
  })
  .refine((r) => parseHm(r.end) > parseHm(r.start), { message: 'Кінець має бути пізніше початку', path: ['end'] });

const DaySchema = z.array(TimeRangeSchema).max(4).refine(
  (ranges) => {
    const sorted = [...ranges].sort((a, b) => parseHm(a.start) - parseHm(b.start));
    return sorted.every((r, i) => i === 0 || parseHm(r.start) >= parseHm(sorted[i - 1]!.end));
  },
  { message: 'Проміжки часу перетинаються' },
);

export const TeamCalendarSchema = z
  .object({
    timezone: z.string().refine(isValidTimeZone, 'Невідомий часовий пояс'),
    weekly: z.array(DaySchema).length(7, 'Потрібно 7 днів (пн–нд)'),
    holidays: z.array(IsoDate).max(400).default([]),
    dayLengthMinutes: z.number().int().min(1).max(1440).optional(),
  })
  .refine((c) => c.weekly.some((d) => d.length > 0), { message: 'Потрібен хоча б один робочий день', path: ['weekly'] });

export const TeamSchema = z.object({
  name: text(100, 'Назва'),
  defaultLanguage: LanguageSchema,
  calendar: TeamCalendarSchema,
});
export type TeamInput = z.infer<typeof TeamSchema>;

export const AgentSchema = z.object({
  email: EmailSchema,
  name: text(200, "Ім'я"),
  role: z.enum(['agent', 'lead', 'admin']),
  password: z.string().min(8, 'Щонайменше 8 символів').max(200).optional(),
  teamIds: z.array(IdSchema).max(20).default([]),
  maxOpenTickets: z.coerce.number().int().min(1, 'Щонайменше 1').max(500, 'Не більше 500'),
  languages: z.array(LanguageSchema).min(1, 'Оберіть хоча б одну мову'),
});
export type AgentInput = z.infer<typeof AgentSchema>;

export const RoutingRuleSchema = z
  .object({
    name: text(100, 'Назва'),
    position: z.coerce.number().int().min(0).max(10_000),
    toAddress: EmailSchema.optional(),
    subjectKeywords: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
    language: LanguageSchema.optional(),
    teamId: IdSchema,
    priority: PrioritySchema.optional(),
    enabled: z.boolean().default(true),
  })
  .refine((r) => r.toAddress || r.subjectKeywords.length > 0 || r.language, {
    message: 'Потрібна хоча б одна умова',
    path: ['toAddress'],
  });
export type RoutingRuleInput = z.infer<typeof RoutingRuleSchema>;
