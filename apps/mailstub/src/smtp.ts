import { simpleParser, AddressObject } from 'mailparser';
import { SMTPServer } from 'smtp-server';
import { Chaos } from './chaos';
import { MailStore, StoredMail } from './store';

function addresses(a: AddressObject | AddressObject[] | undefined): string[] {
  if (!a) return [];
  const list = Array.isArray(a) ? a : [a];
  return list.flatMap((x) => x.value.map((v) => (v.address ?? '').toLowerCase())).filter(Boolean);
}

/**
 * SMTP sink for the helpdesk's outgoing mail. Accepts anything (no auth, no TLS) and stores it with
 * its headers. In chaos mode every 10th transaction is answered `451 4.3.0` after the data was
 * received — a temporary failure the sender must retry without producing a duplicate.
 */
export function createSmtpServer(store: MailStore, chaos: Chaos, onAccepted: (mail: StoredMail) => void): SMTPServer {
  return new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    logger: false,
    size: 25 * 1024 * 1024,
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        if (chaos.nextSmtpFails()) {
          const err = new Error('Temporary local problem, please try again') as Error & { responseCode: number };
          err.responseCode = 451;
          callback(err);
          return;
        }
        simpleParser(Buffer.concat(chunks))
          .then((parsed) => {
            const headers: Record<string, string> = {};
            for (const line of parsed.headerLines) headers[line.key] = line.line.slice(line.line.indexOf(':') + 1).trim();
            const rcpt = session.envelope.rcptTo.map((r) => r.address.toLowerCase());
            const stored = store.addOutgoing({
              messageId: parsed.messageId ?? `<no-id-${Date.now()}-${Math.random()}@stub>`,
              from: addresses(parsed.from)[0] ?? session.envelope.mailFrom?.toString() ?? '',
              to: rcpt.length ? rcpt : addresses(parsed.to),
              subject: parsed.subject ?? '',
              text: parsed.text ?? '',
              headers,
            });
            callback();
            if (stored.deliveries === 1) onAccepted(stored);
          })
          .catch((err: Error) => callback(err));
      });
    },
  });
}
