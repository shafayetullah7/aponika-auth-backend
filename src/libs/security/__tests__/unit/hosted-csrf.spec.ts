import { assertHostedCsrf } from '../../hosted-csrf';

describe('hosted CSRF', () => {
  it.each(['user-xsrf-token', 'xsrf-token'])('requires a matching %s cookie and header', (name) => {
    expect(() => assertHostedCsrf({ cookies: { [name]: 'nonce' }, headers: { 'x-xsrf-token': 'nonce' } }, name)).not.toThrow();
    for (const header of [undefined, '', 'different', ['nonce'], 'n'.repeat(257)]) {
      expect(() => assertHostedCsrf({ cookies: { [name]: 'nonce' }, headers: { 'x-xsrf-token': header } }, name)).toThrow('Invalid CSRF token');
    }
    expect(() => assertHostedCsrf({ cookies: {}, headers: { 'x-xsrf-token': 'nonce' } }, name)).toThrow('Invalid CSRF token');
  });
});
