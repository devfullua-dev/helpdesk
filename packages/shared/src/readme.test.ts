import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { statusTableMarkdown } from './status';

describe('README', () => {
  it('status table matches TRANSITIONS (behaviour and documentation cannot drift apart)', () => {
    const readme = readFileSync(join(__dirname, '../../../README.md'), 'utf8');
    const block = /<!-- status-table:start -->\n([\s\S]*?)\n<!-- status-table:end -->/.exec(readme);
    expect(block, 'README has the status-table markers').not.toBeNull();
    expect(block![1], `regenerate with: node -e "console.log(require('@helpdesk/shared').statusTableMarkdown())"`).toBe(statusTableMarkdown());
  });
});
