import { describe, expect, it } from 'vitest';
import { allowedTargets, canTransition } from './status';

describe('status transitions', () => {
  it('closed is final for everyone', () => {
    for (const actor of ['agent', 'lead', 'admin', 'customer', 'system'] as const) {
      expect(allowedTargets('closed', actor)).toEqual([]);
    }
  });

  it('customer reply reopens resolved and ends waiting', () => {
    expect(canTransition('resolved', 'open', 'customer')).toBe(true);
    expect(canTransition('waiting_customer', 'open', 'customer')).toBe(true);
    expect(canTransition('open', 'resolved', 'customer')).toBe(false);
  });

  it('only leads/admins close without resolving; auto-close is the system', () => {
    expect(canTransition('open', 'closed', 'agent')).toBe(false);
    expect(canTransition('open', 'closed', 'lead')).toBe(true);
    expect(canTransition('resolved', 'closed', 'system')).toBe(true);
  });
});
