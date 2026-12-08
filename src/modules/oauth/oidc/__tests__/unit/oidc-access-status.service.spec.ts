import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { OidcAccessStatusService } from '../../token/oidc-access-status.service';

describe('OidcAccessStatusService', () => {
  const claims = { sub: 'user-1', aponika_grant_id: 'grant-1', aponika_generation: 2 };
  const verifier = { verifyAccessToken: jest.fn() };
  const accounts = { findAccount: jest.fn() };
  const storage = { isAccessGrantActive: jest.fn() };
  const service = new OidcAccessStatusService(verifier as never, storage as never, accounts as never, { OIDC_STORAGE_BACKEND: 'postgres' } as never);

  beforeEach(() => {
    jest.clearAllMocks();
    verifier.verifyAccessToken.mockResolvedValue({ payload: claims });
    accounts.findAccount.mockResolvedValue({ accountId: 'user-1' });
    storage.isAccessGrantActive.mockResolvedValue(true);
  });

  it('accepts a signed token for an eligible account with a live grant', async () => {
    await expect(service.assertActive('jwt')).resolves.toBeUndefined();
    expect(storage.isAccessGrantActive).toHaveBeenCalledWith('user-1', 'grant-1', 2);
  });
  it('rejects an inactive grant or stale account generation', async () => {
    storage.isAccessGrantActive.mockResolvedValueOnce(false);
    await expect(service.assertActive('jwt')).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('rejects an ineligible account before grant lookup', async () => {
    accounts.findAccount.mockResolvedValueOnce(undefined);
    await expect(service.assertActive('jwt')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(storage.isAccessGrantActive).not.toHaveBeenCalled();
  });
  it('rejects legacy tokens without signed status claims', async () => {
    verifier.verifyAccessToken.mockResolvedValueOnce({ payload: { sub: 'user-1' } });
    await expect(service.assertActive('jwt')).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('fails closed when state is unavailable', async () => {
    storage.isAccessGrantActive.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(service.assertActive('jwt')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
