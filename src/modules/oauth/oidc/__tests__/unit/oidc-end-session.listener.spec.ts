import { JwtService } from '@nestjs/jwt';
import { CookieService } from '@/libs/cookie/cookie.service';
import { UserAuthService } from '@/modules/user-auth/user-auth.service';
import { OidcEndSessionListener } from '../../logout/oidc-end-session.listener';
import {
  readEndSessionAccountId,
  readEndSessionLogoutState,
} from '../../provider/oidc-provider.types';

describe('readEndSessionAccountId', () => {
  it('reads accountId from oidc session', () => {
    expect(
      readEndSessionAccountId({
        oidc: { session: { accountId: 'user-from-session' } },
      }),
    ).toBe('user-from-session');
  });

  it('reads sub from id_token_hint entity', () => {
    expect(
      readEndSessionAccountId({
        oidc: {
          entities: {
            IdTokenHint: { payload: { sub: 'user-from-hint' } },
          },
        },
      }),
    ).toBe('user-from-hint');
  });

  it('prefers oidc session accountId over id_token_hint', () => {
    expect(
      readEndSessionAccountId({
        oidc: {
          session: { accountId: 'session-user' },
          entities: {
            IdTokenHint: { payload: { sub: 'hint-user' } },
          },
        },
      }),
    ).toBe('session-user');
  });
});

describe('readEndSessionLogoutState', () => {
  it('reads state from oidc params then query', () => {
    expect(
      readEndSessionLogoutState({
        oidc: { params: { state: 'all.abc' } },
        req: { query: { state: 'browser.ignored' } },
      }),
    ).toBe('all.abc');

    expect(
      readEndSessionLogoutState({
        oidc: {},
        req: { query: { state: 'browser.xyz' } },
      }),
    ).toBe('browser.xyz');
  });

  it('reads RP state from oidc session logout details (confirm hop)', () => {
    expect(
      readEndSessionLogoutState({
        oidc: {
          params: { logout: 'yes' },
          session: { state: { state: 'all.from-session', secret: 'xsrf' } },
        },
      }),
    ).toBe('all.from-session');
  });
});

describe('OidcEndSessionListener', () => {
  const secret = 'disposable-unit-test-secret-not-production';
  const jwt = new JwtService({});
  const auth = {
    logoutAllActiveSessions: jest.fn().mockResolvedValue(undefined),
    logout: jest.fn().mockResolvedValue(undefined),
  };
  const cookies = { clearUserTokens: jest.fn() };
  const sessions = {
    getSessionWithUser: jest.fn(),
    isSessionActive: jest.fn(),
  };
  const storage = { withMutation: jest.fn() };
  const listener = new OidcEndSessionListener(
    auth as unknown as UserAuthService,
    cookies as unknown as CookieService,
    jwt,
    { JWT_USER_ACCESS_SECRET: secret, NODE_ENV: 'test' } as never,
    sessions as never,
    storage as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    sessions.getSessionWithUser.mockResolvedValue({
      user: { id: 'user-1' },
      session: { id: 'session-1', userId: 'user-1' },
    });
    sessions.isSessionActive.mockReturnValue(true);
  });

  const token = (claims = {}, key = secret, expiresIn = 60) =>
    jwt.sign({ sub: 'user-1', sessionId: 'session-1', role: 'user', ...claims },
      { secret: key, expiresIn });

  async function emit(raw: string | undefined, logout = 'yes', state = 'browser.x', accountId: string | null = 'user-1') {
    const res = {};
    listener.attach({
      use: jest.fn(),
      on: (_event: string, handler: (value: unknown) => void) => handler({
        req: { cookies: { userAccessToken: raw }, ip: '127.0.0.1' },
        res,
        oidc: {
          params: { logout },
          session: { accountId, state: { state } },
          entities: { IdTokenHint: { payload: { sub: 'user-1' } } },
        },
      }),
    } as never);
    await new Promise<void>((resolve) => setImmediate(resolve));
    return res;
  }

  it('revokes only the verified current session by default', async () => {
    const res = await emit(token());
    expect(cookies.clearUserTokens).toHaveBeenCalledWith(res);
    expect(auth.logout).toHaveBeenCalledWith('session-1', 'user-1', '127.0.0.1');
    expect(auth.logoutAllActiveSessions).not.toHaveBeenCalled();
  });

  it('requires explicit all-device confirmation in addition to RP state', async () => {
    await emit(token(), 'yes', 'all.x');
    expect(auth.logout).toHaveBeenCalled();
    expect(auth.logoutAllActiveSessions).not.toHaveBeenCalled();
    await emit(token(), 'all', 'all.x');
    expect(auth.logoutAllActiveSessions).toHaveBeenCalledWith('user-1', '127.0.0.1');
  });

  it.each([
    ['missing', () => undefined],
    ['forged', () => token({}, 'incorrect-secret')],
    ['expired', () => token({}, secret, -10)],
    ['wrong role', () => token({ role: 'admin' })],
    ['mismatched subject', () => token({ sub: 'other-user' })],
  ] as const)('rejects %s hosted credentials', async (_name, makeToken) => {
    await emit(makeToken(), 'all', 'all.x');
    expect(cookies.clearUserTokens).toHaveBeenCalled();
    expect(sessions.getSessionWithUser).not.toHaveBeenCalled();
    expect(auth.logout).not.toHaveBeenCalled();
    expect(auth.logoutAllActiveSessions).not.toHaveBeenCalled();
  });

  it('does not authorize hosted revocation using only an RP token hint', async () => {
    await emit(token(), 'all', 'all.x', null);
    expect(auth.logoutAllActiveSessions).not.toHaveBeenCalled();
    expect(auth.logout).not.toHaveBeenCalled();
  });

  it('rejects foreign and inactive stored sessions', async () => {
    sessions.getSessionWithUser.mockResolvedValueOnce({
      user: { id: 'other-user' },
      session: { id: 'session-1', userId: 'other-user' },
    });
    await emit(token(), 'all', 'all.x');
    sessions.isSessionActive.mockReturnValue(false);
    await emit(token(), 'all', 'all.x');
    expect(auth.logoutAllActiveSessions).not.toHaveBeenCalled();
    expect(auth.logout).not.toHaveBeenCalled();
  });

  it('retains hosted credentials when revocation fails', async () => {
    auth.logout.mockRejectedValueOnce(new Error('database unavailable'));
    await emit(token());
    expect(cookies.clearUserTokens).not.toHaveBeenCalled();
  });

  it('does not clear hosted cookies or revoke on RP-only logout', async () => {
    await emit(token(), '');
    expect(cookies.clearUserTokens).not.toHaveBeenCalled();
    expect(auth.logout).not.toHaveBeenCalled();
  });
});
