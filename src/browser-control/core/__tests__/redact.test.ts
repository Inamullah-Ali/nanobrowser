import { describe, expect, it } from 'vitest';
import { maskSecrets, rememberSecret } from '../redact';

describe('rememberSecret', () => {
  it('can mask short values explicitly submitted through the human-input card', () => {
    const secrets = new Set<string>();
    rememberSecret(secrets, '  1234  ', true);

    expect(maskSecrets({ text: 'Code entered: 1234' }, secrets, '[redacted]')).toEqual({
      text: 'Code entered: [redacted]',
    });
  });

  it('keeps the normal minimum length for values not explicitly submitted by the user', () => {
    const secrets = new Set<string>();
    rememberSecret(secrets, '1234');

    expect(secrets.size).toBe(0);
  });
});
