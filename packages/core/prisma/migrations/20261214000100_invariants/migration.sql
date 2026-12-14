-- Hand-written part of the schema: what Prisma cannot express.
-- Every invariant that can live in the database lives here, so no code path can bypass it.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------------------------------------
-- Application clock. Every rule-related time comparison uses app_now(), never now(): tests and the
-- "move the clock by 3 days" e2e shift one row and every process (api ×2, workers) follows at once.
-- ---------------------------------------------------------------------------------------------
-- {"offsetMs": n} shifts real time; {"frozenAt": ts} additionally stops it (deterministic tests).
CREATE FUNCTION app_now() RETURNS timestamptz
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT (value->>'frozenAt')::timestamptz FROM app_settings WHERE key = 'clock'), now())
       + make_interval(secs => COALESCE(
           (SELECT (value->>'offsetMs')::double precision / 1000 FROM app_settings WHERE key = 'clock'), 0));
$$;

-- ---------------------------------------------------------------------------------------------
-- Agent load: open_count is maintained by a trigger on tickets and capped by a CHECK.
-- Whatever the code does (auto-assignment, transfer, "take", merge, status change, shift end),
-- an agent can never hold more active tickets than max_open_tickets: the transaction fails instead.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE users
  ADD CONSTRAINT users_open_count_range CHECK (open_count >= 0 AND open_count <= max_open_tickets),
  ADD CONSTRAINT users_max_open_positive CHECK (max_open_tickets > 0);

CREATE FUNCTION ticket_is_active(s ticket_status) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$ SELECT s IN ('new', 'open', 'waiting_customer', 'on_hold') $$;

CREATE FUNCTION tickets_maintain_open_count() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  old_holder int := NULL;
  new_holder int := NULL;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.assignee_id IS NOT NULL AND ticket_is_active(OLD.status) THEN
    old_holder := OLD.assignee_id;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.assignee_id IS NOT NULL AND ticket_is_active(NEW.status) THEN
    new_holder := NEW.assignee_id;
  END IF;
  IF old_holder IS DISTINCT FROM new_holder THEN
    IF old_holder IS NOT NULL THEN
      UPDATE users SET open_count = open_count - 1 WHERE id = old_holder;
    END IF;
    IF new_holder IS NOT NULL THEN
      UPDATE users SET open_count = open_count + 1, last_assigned_at = app_now() WHERE id = new_holder;
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER tickets_open_count
AFTER INSERT OR UPDATE OF assignee_id, status OR DELETE ON tickets
FOR EACH ROW EXECUTE FUNCTION tickets_maintain_open_count();

-- ---------------------------------------------------------------------------------------------
-- Ticket integrity
-- ---------------------------------------------------------------------------------------------
ALTER TABLE tickets
  ADD CONSTRAINT tickets_not_merged_into_self CHECK (merged_into_id IS NULL OR merged_into_id <> id),
  -- a merged duplicate is always closed and unassigned
  ADD CONSTRAINT tickets_merged_is_closed CHECK (merged_into_id IS NULL OR (status = 'closed' AND assignee_id IS NULL)),
  ADD CONSTRAINT tickets_closed_has_time CHECK (status <> 'closed' OR closed_at IS NOT NULL),
  ADD CONSTRAINT tickets_language_len CHECK (char_length(language) BETWEEN 2 AND 8),
  ADD CONSTRAINT tickets_subject_len CHECK (char_length(subject) <= 500);

-- Merge targets must be roots: no chains, therefore no cycles (A→B and B→A cannot both commit).
CREATE FUNCTION tickets_merge_target_is_root() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.merged_into_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM tickets WHERE id = NEW.merged_into_id AND merged_into_id IS NOT NULL) THEN
    RAISE EXCEPTION 'merge target % is itself merged', NEW.merged_into_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE CONSTRAINT TRIGGER tickets_merge_root
AFTER INSERT OR UPDATE OF merged_into_id ON tickets
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW.merged_into_id IS NOT NULL) EXECUTE FUNCTION tickets_merge_target_is_root();

-- At most one running SLA pause per ticket
CREATE UNIQUE INDEX sla_pauses_one_open ON sla_pauses (ticket_id) WHERE ended_at IS NULL;
ALTER TABLE sla_pauses ADD CONSTRAINT sla_pauses_order CHECK (ended_at IS NULL OR ended_at >= started_at);

-- ---------------------------------------------------------------------------------------------
-- Messages
-- ---------------------------------------------------------------------------------------------
ALTER TABLE messages
  -- only agent replies have a delivery lifecycle (undo window); everything else is plain
  ADD CONSTRAINT messages_delivery_only_for_replies CHECK ((kind = 'reply') = (delivery_status IS NOT NULL)),
  ADD CONSTRAINT messages_reply_has_send_at CHECK (kind <> 'reply' OR send_at IS NOT NULL),
  ADD CONSTRAINT messages_sent_has_time CHECK (delivery_status IS DISTINCT FROM 'sent' OR sent_at IS NOT NULL),
  ADD CONSTRAINT messages_author CHECK (
    (kind = 'customer' AND author_customer_id IS NOT NULL AND author_user_id IS NULL) OR
    (kind IN ('reply', 'note') AND author_user_id IS NOT NULL AND author_customer_id IS NULL) OR
    (kind = 'system')),
  ADD CONSTRAINT messages_body_len CHECK (char_length(body) <= 100000);

-- Full-text search over the conversation ('simple': Postgres has no Ukrainian dictionary)
ALTER TABLE messages ADD COLUMN body_tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', left(body, 20000))) STORED;
CREATE INDEX messages_body_tsv ON messages USING gin (body_tsv);
ALTER TABLE tickets ADD COLUMN subject_tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', subject)) STORED;
CREATE INDEX tickets_subject_tsv ON tickets USING gin (subject_tsv);

-- Customer search by e-mail / name fragments
CREATE INDEX customers_email_trgm ON customers USING gin (email gin_trgm_ops);
CREATE INDEX customers_name_trgm ON customers USING gin (name gin_trgm_ops);
ALTER TABLE customers ADD CONSTRAINT customers_email_lower CHECK (email = lower(email));

-- Delivery worker: replies whose undo window is over
CREATE INDEX messages_scheduled ON messages (send_at) WHERE delivery_status = 'scheduled';

-- ---------------------------------------------------------------------------------------------
-- Queues and timers: partial indexes keep the hot sets tiny next to 500k closed tickets
-- ---------------------------------------------------------------------------------------------
-- agent queue sorted by SLA
CREATE INDEX tickets_agent_queue ON tickets (assignee_id, sla_next_due_at NULLS LAST, id)
  WHERE status IN ('new', 'open', 'waiting_customer', 'on_hold');
-- team queue (unassigned) in assignment order
CREATE INDEX tickets_team_unassigned ON tickets (team_id, queued_at, id)
  WHERE assignee_id IS NULL AND status IN ('new', 'open', 'waiting_customer', 'on_hold');
-- active tickets per team (lead dashboard)
CREATE INDEX tickets_team_active ON tickets (team_id, sla_next_due_at NULLS LAST)
  WHERE status IN ('new', 'open', 'waiting_customer', 'on_hold');
-- SLA sweeper
CREATE INDEX tickets_sla_next_event ON tickets (sla_next_event_at) WHERE sla_next_event_at IS NOT NULL;
-- auto-close sweeper
CREATE INDEX tickets_autoclose ON tickets (autoclose_at) WHERE status = 'resolved';
-- reports by period
CREATE INDEX tickets_created_team ON tickets (created_at, team_id) INCLUDE (assignee_id, first_response_at, resolved_at, fr_met, res_met);

-- inbound mail not processed yet (sweeper after kill -9 / FLUSHALL)
CREATE INDEX inbound_unprocessed ON inbound_emails (id) WHERE processed_at IS NULL;
-- outbox due for (re)sending
CREATE INDEX outbound_due ON outbound_emails (next_attempt_at) WHERE status IN ('pending', 'sending');
ALTER TABLE outbound_emails ADD CONSTRAINT outbound_sent_has_time CHECK (status <> 'sent' OR sent_at IS NOT NULL);

-- surveys
ALTER TABLE surveys ADD CONSTRAINT surveys_rating CHECK (rating IS NULL OR rating BETWEEN 1 AND 5);
ALTER TABLE surveys ADD CONSTRAINT surveys_comment_len CHECK (comment IS NULL OR char_length(comment) <= 2000);
CREATE INDEX surveys_answered ON surveys (ticket_id) WHERE rating IS NOT NULL;

-- routing / attachments
ALTER TABLE attachments ADD CONSTRAINT attachments_size CHECK (size >= 0 AND size <= 10485760);
ALTER TABLE attachment_blobs ADD CONSTRAINT attachment_blobs_size CHECK (size >= 0 AND size <= 10485760);

-- unread notifications
CREATE INDEX notifications_unread ON notifications (user_id, id) WHERE read_at IS NULL;

-- clock row exists from the start
INSERT INTO app_settings (key, value) VALUES ('clock', '{"offsetMs": 0}') ON CONFLICT DO NOTHING;
