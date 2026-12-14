import { describe, expect, it } from 'vitest';
import { isApiErrorBody } from './errors';

describe('isApiErrorBody', () => {
  it('accepts the common error envelope', () => {
    expect(isApiErrorBody({ error: { code: 'NOT_FOUND', message: 'x' }, requestId: 'r' })).toBe(true);
  });
  it('rejects anything else', () => {
    expect(isApiErrorBody(null)).toBe(false);
    expect(isApiErrorBody({ message: 'Internal server error' })).toBe(false);
  });
});
