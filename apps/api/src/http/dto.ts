import { PRIORITIES, TICKET_STATUSES } from '@helpdesk/shared';
import { z } from 'zod';
import { component } from './openapi';

/** Response shapes (Zod → OpenAPI components → generated web types). */

const iso = z.string().describe('ISO 8601 date-time');
const isoN = iso.nullable();
const Status = z.enum(TICKET_STATUSES);
const Priority = z.enum(PRIORITIES);

export const UserRef = component('UserRef', z.object({ id: z.number().int(), name: z.string() }));
export const CustomerRef = component('CustomerRef', z.object({ id: z.number().int(), email: z.string(), name: z.string().nullable() }));

export const SlaClock = component(
  'SlaClock',
  z.object({
    dueAt: isoN.describe('null while the clock is paused or stopped'),
    warnAt: isoN,
    warnedAt: isoN,
    breachedAt: isoN,
    met: z.boolean().nullable(),
  }),
);

export const TicketSummary = component(
  'TicketSummary',
  z.object({
    id: z.number().int(),
    ref: z.string().describe('HD-000123'),
    subject: z.string(),
    status: Status,
    priority: Priority,
    language: z.string(),
    channel: z.enum(['email', 'web']),
    teamId: z.number().int(),
    assignee: UserRef.nullable(),
    customer: CustomerRef,
    createdAt: iso,
    updatedAt: iso,
    firstResponseAt: isoN,
    slaNextDueAt: isoN.describe('nearest pending deadline (queue order)'),
    slaPausedAt: isoN,
    firstResponse: SlaClock,
    resolution: SlaClock,
    mergedIntoId: z.number().int().nullable(),
    parentTicketId: z.number().int().nullable(),
    version: z.number().int(),
  }),
);

export const TicketList = component(
  'TicketList',
  z.object({ items: z.array(TicketSummary), serverNow: iso.describe('server clock; remaining SLA = dueAt − serverNow') }),
);

export const AttachmentInfo = component(
  'AttachmentInfo',
  z.object({ id: z.number().int(), filename: z.string(), contentType: z.string(), size: z.number().int() }),
);

export const MessageView = component(
  'MessageView',
  z.object({
    id: z.number().int(),
    ticketId: z.number().int(),
    originalTicketId: z.number().int(),
    kind: z.enum(['customer', 'reply', 'note', 'system']),
    author: z.object({ type: z.enum(['customer', 'staff', 'system']), id: z.number().int().nullable(), name: z.string().nullable() }),
    body: z.string(),
    createdAt: iso,
    deliveryStatus: z.enum(['scheduled', 'sent', 'cancelled']).nullable(),
    sendAt: isoN,
    sentAt: isoN,
    attachments: z.array(AttachmentInfo),
  }),
);

export const EventView = component(
  'EventView',
  z.object({
    id: z.number().int(),
    ticketId: z.number().int(),
    teamId: z.number().int(),
    type: z.string(),
    actorUserId: z.number().int().nullable(),
    actorName: z.string().nullable(),
    actorKind: z.string(),
    data: z.record(z.string(), z.unknown()),
    createdAt: iso,
  }),
);

export const TicketDetail = component(
  'TicketDetail',
  z.object({
    ticket: TicketSummary,
    team: z.object({ id: z.number().int(), name: z.string(), timezone: z.string() }),
    messages: z.array(MessageView),
    events: z.array(EventView),
    mergedChildren: z.array(z.object({ id: z.number().int(), ref: z.string() })),
    allowedStatuses: z.array(Status),
    serverNow: iso,
  }),
);

export const EventsPage = component('EventsPage', z.object({ items: z.array(EventView), serverNow: iso }));

export const NewMessagesConflict = component(
  'NewMessagesConflict',
  z.object({
    error: z.object({
      code: z.literal('TICKET_HAS_NEW_MESSAGES'),
      message: z.string(),
      details: z.object({ messages: z.array(MessageView), lastMessageId: z.number().int() }),
    }),
    requestId: z.string(),
  }),
);

export const Me = component(
  'Me',
  z.object({
    id: z.number().int(),
    email: z.string(),
    name: z.string(),
    role: z.enum(['agent', 'lead', 'admin']),
    teamIds: z.array(z.number().int()),
    onShift: z.boolean(),
    openCount: z.number().int(),
    maxOpenTickets: z.number().int(),
    languages: z.array(z.string()),
  }),
);

export const LoginResult = component('LoginResult', z.object({ user: Me, token: z.string(), expiresAt: iso }));

export const TeamView = component(
  'TeamView',
  z.object({
    id: z.number().int(),
    name: z.string(),
    timezone: z.string(),
    weekly: z.array(z.array(z.object({ start: z.string(), end: z.string() }))),
    holidays: z.array(z.string()),
    dayLengthMinutes: z.number().int().nullable(),
    defaultLanguage: z.string(),
  }),
);

export const AgentView = component(
  'AgentView',
  z.object({
    id: z.number().int(),
    email: z.string(),
    name: z.string(),
    role: z.enum(['agent', 'lead', 'admin']),
    teamIds: z.array(z.number().int()),
    onShift: z.boolean(),
    openCount: z.number().int(),
    maxOpenTickets: z.number().int(),
    languages: z.array(z.string()),
    lastAssignedAt: isoN,
    disabled: z.boolean(),
  }),
);

export const RoutingRuleView = component(
  'RoutingRuleView',
  z.object({
    id: z.number().int(),
    name: z.string(),
    position: z.number().int(),
    toAddress: z.string().nullable(),
    subjectKeywords: z.array(z.string()),
    language: z.string().nullable(),
    teamId: z.number().int(),
    priority: Priority.nullable(),
    enabled: z.boolean(),
  }),
);

export const NotificationView = component(
  'NotificationView',
  z.object({
    id: z.number().int(),
    type: z.string(),
    ticketId: z.number().int().nullable(),
    data: z.record(z.string(), z.unknown()),
    createdAt: iso,
    readAt: isoN,
  }),
);

export const NotificationList = component('NotificationList', z.object({ items: z.array(NotificationView), unread: z.number().int() }));

export const Dashboard = component(
  'Dashboard',
  z.object({
    teams: z.array(z.object({ id: z.number().int(), name: z.string(), unassigned: z.number().int(), active: z.number().int(), atRisk: z.number().int(), breached: z.number().int() })),
    agents: z.array(AgentView),
    unassigned: z.array(TicketSummary),
    atRisk: z.array(TicketSummary),
    breached: z.array(TicketSummary),
    serverNow: iso,
  }),
);

const Stat = z.object({
  tickets: z.number().int(),
  firstResponseMedianMin: z.number().nullable(),
  firstResponseP90Min: z.number().nullable(),
  resolutionMedianMin: z.number().nullable(),
  resolutionP90Min: z.number().nullable(),
  slaMetShare: z.number().nullable().describe('0..1, tickets that met both clocks among those with a verdict'),
  ratingAvg: z.number().nullable(),
  ratings: z.number().int(),
});

export const Report = component(
  'Report',
  z.object({
    from: z.string(),
    to: z.string(),
    total: Stat,
    byTeam: z.array(Stat.extend({ teamId: z.number().int(), name: z.string() })),
    byAgent: z.array(Stat.extend({ agentId: z.number().int(), name: z.string() })),
    tookMs: z.number(),
  }),
);

export const PortalView = component(
  'PortalView',
  z.object({
    ticket: z.object({ id: z.number().int(), ref: z.string(), subject: z.string(), status: Status, createdAt: iso, closed: z.boolean() }),
    messages: z.array(MessageView),
    lastEventId: z.number().int(),
  }),
);

export const CreatedTicket = component('CreatedTicket', z.object({ id: z.number().int(), ref: z.string() }));

export const SurveyViewDto = component(
  'SurveyView',
  z.object({ ticketRef: z.string(), rating: z.number().int().nullable(), comment: z.string().nullable(), expiresAt: iso, expired: z.boolean() }),
);

export const JobFailureView = component(
  'JobFailureView',
  z.object({
    id: z.number().int(),
    queue: z.string(),
    jobName: z.string(),
    jobKey: z.string(),
    payload: z.unknown(),
    error: z.string(),
    attempts: z.number().int(),
    failedAt: iso,
    resolvedAt: isoN,
  }),
);

export const ClockView = component('ClockView', z.object({ now: iso, offsetMs: z.number(), frozen: z.boolean() }));

export const Ok = component('Ok', z.object({ ok: z.literal(true) }));
