import { AccountRevocationService } from '../../account-revocation.service';
import { revokeOidcAccount } from '@/modules/oauth/oidc/provider/oidc-postgres.adapter';

jest.mock('../../hosted-account-lock', () => ({ lockHostedAccount: jest.fn() }));

jest.mock('@/modules/oauth/oidc/provider/oidc-postgres.adapter', () => ({ revokeOidcAccount: jest.fn() }));

describe('AccountRevocationService', () => {
  const storage = {};
  const sessions = { revokeAllActiveByUserId: jest.fn() };
  const drizzle = { transaction: jest.fn() };
  const tx = {} as never;
  const revoke = jest.mocked(revokeOidcAccount);
  const service = new AccountRevocationService(storage as never, sessions as never, drizzle as never, { OIDC_STORAGE_BACKEND: 'postgres' } as never);
  beforeEach(() => {
    jest.clearAllMocks();
    revoke.mockImplementation(async (_storage, _id, complete) => { await complete?.(tx); });
  });
  it('runs account mutation and hosted revocation inside provider transaction', async () => {
    const change = jest.fn().mockResolvedValue(undefined);
    await service.revoke('user-1', change);
    expect(revoke).toHaveBeenCalledWith(storage, 'user-1', expect.any(Function));
    expect(change).toHaveBeenCalledWith(tx);
    expect(sessions.revokeAllActiveByUserId).toHaveBeenCalledWith('user-1', tx);
    expect(drizzle.transaction).not.toHaveBeenCalled();
  });
  it('propagates failure and does not continue to hosted revocation', async () => {
    await expect(service.revoke('user-1', async () => { throw new Error('mutation failed'); })).rejects.toThrow('mutation failed');
    expect(sessions.revokeAllActiveByUserId).not.toHaveBeenCalled();
  });
});
