import { UserStatusEnum } from '@/_db/drizzle/enum';
import { OidcAccountService } from '../../login/oidc-account.service';

describe('OidcAccountService', () => {
  const identity = {
    findById: jest.fn(),
    findCredentialByUserId: jest.fn(),
  };
  const service = new OidcAccountService(identity as never);

  beforeEach(() => {
    jest.resetAllMocks();
    identity.findById.mockResolvedValue({
      id: 'user-1', email: 'user@example.com', status: UserStatusEnum.ACTIVE,
    });
    identity.findCredentialByUserId.mockResolvedValue({ emailVerified: true });
  });

  it('returns claims for a verified active account', async () => {
    const account = await service.findAccount({}, 'user-1');
    expect(account?.accountId).toBe('user-1');
    await expect(account?.claims()).resolves.toMatchObject({
      sub: 'user-1', email_verified: true,
    });
  });

  it('rejects a suspended account', async () => {
    identity.findById.mockResolvedValueOnce({ status: UserStatusEnum.SUSPENDED });
    await expect(service.findAccount({}, 'user-1')).resolves.toBeUndefined();
  });

  it.each([null, { emailVerified: false }])('rejects absent or unverified credentials: %j', async (credential) => {
    identity.findCredentialByUserId.mockResolvedValueOnce(credential);
    await expect(service.findAccount({}, 'user-1')).resolves.toBeUndefined();
  });
});
