/**
 * Chaos mode (MAIL_CHAOS=1, can be toggled at runtime through the API for tests):
 *  - every inbound mail is delivered twice, at the same time, to both api copies;
 *  - every 10th outgoing SMTP transaction gets a temporary error (451) after DATA;
 *  - every 5th accepted outgoing mail to a customer triggers an auto-reply or a bounce
 *    (alternating) sent back into the helpdesk.
 */
export class Chaos {
  private smtpCount = 0;
  private acceptedCount = 0;

  constructor(public enabled: boolean) {}

  /** Called for every DATA command; true → answer with 451. */
  nextSmtpFails(): boolean {
    if (!this.enabled) return false;
    this.smtpCount += 1;
    return this.smtpCount % 10 === 0;
  }

  inboundCopies(): number {
    return this.enabled ? 2 : 1;
  }

  /** Called for every accepted mail to a customer; what to send back, if anything. */
  nextAutoResponse(): 'auto_reply' | 'bounce' | null {
    if (!this.enabled) return null;
    this.acceptedCount += 1;
    if (this.acceptedCount % 5 !== 0) return null;
    return (this.acceptedCount / 5) % 2 === 1 ? 'auto_reply' : 'bounce';
  }

  reset(enabled = this.enabled): void {
    this.enabled = enabled;
    this.smtpCount = 0;
    this.acceptedCount = 0;
  }

  state() {
    return { enabled: this.enabled, smtpTransactions: this.smtpCount, acceptedToCustomers: this.acceptedCount };
  }
}
