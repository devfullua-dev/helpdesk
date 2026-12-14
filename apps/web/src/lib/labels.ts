import { TICKET_STATUSES, type TicketStatus } from '@helpdesk/shared';
export const STATUS_LABEL: Record<string, string> = {
  new: 'Новий',
  open: 'Відкритий',
  waiting_customer: 'Чекаємо клієнта',
  on_hold: 'Відкладений',
  resolved: 'Вирішений',
  closed: 'Закритий',
};

export const PRIORITY_LABEL: Record<string, string> = { urgent: 'Терміновий', high: 'Високий', normal: 'Звичайний', low: 'Низький' };

export const ROLE_LABEL: Record<string, string> = { agent: 'Агент', lead: 'Керівник', admin: 'Адміністратор' };

export const LANG_LABEL: Record<string, string> = { uk: 'Українська', en: 'English', pl: 'Polski', ru: 'Русский' };

export const EVENT_LABEL: Record<string, string> = {
  ticket_created: 'Тікет створено',
  assigned: 'Призначено',
  unassigned: 'Повернуто в чергу',
  status_changed: 'Статус змінено',
  priority_changed: 'Пріоритет змінено',
  team_changed: 'Команду змінено',
  customer_message: 'Повідомлення клієнта',
  reply_scheduled: 'Відповідь заплановано',
  reply_sent: 'Відповідь надіслано',
  reply_cancelled: 'Відправку скасовано',
  note_added: 'Внутрішня нотатка',
  merged_into: 'Об’єднано в інший тікет',
  merged_from: 'Приєднано дубль',
  sla_warning: 'Попередження SLA (80%)',
  sla_breached: 'Прострочено SLA',
  survey_sent: 'Надіслано опитування',
  auto_reply_received: 'Отримано автовідповідь',
  mail_bounced: 'Лист не доставлено',
};

export const NOTIFICATION_LABEL: Record<string, string> = {
  sla_warning: 'Спливає строк SLA',
  sla_breached: 'Прострочено SLA',
  assigned: 'Вам призначено тікет',
};

export const PRIORITY_STYLE: Record<string, string> = {
  urgent: 'bg-red-100 text-red-800 ring-red-200',
  high: 'bg-amber-100 text-amber-900 ring-amber-200',
  normal: 'bg-stone-100 text-stone-700 ring-stone-200',
  low: 'bg-stone-50 text-stone-500 ring-stone-200',
};

export const STATUS_STYLE: Record<string, string> = {
  new: 'bg-sky-100 text-sky-800',
  open: 'bg-teal-100 text-teal-800',
  waiting_customer: 'bg-violet-100 text-violet-800',
  on_hold: 'bg-stone-200 text-stone-700',
  resolved: 'bg-emerald-100 text-emerald-800',
  closed: 'bg-stone-100 text-stone-500',
};

/** URL value → ticket status (unknown values are ignored). */
export function asStatus(v: string | null | undefined): TicketStatus | undefined {
  return (TICKET_STATUSES as readonly string[]).includes(v ?? '') ? (v as TicketStatus) : undefined;
}
