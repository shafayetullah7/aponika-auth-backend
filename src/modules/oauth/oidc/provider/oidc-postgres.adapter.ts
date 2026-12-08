import type { DrizzleTx } from '@/_db/drizzle/types';
import type { OidcProviderStorageRepository, OidcStorageMutation } from './oidc-provider-storage.repository';

const grantable = new Set([
  'AccessToken',
  'AuthorizationCode',
  'RefreshToken',
  'DeviceCode',
  'BackchannelAuthenticationRequest',
  'PreAuthorizedCode',
]);

function grantKeyFor(id: string): string {
  return `grant:${id}`;
}

function revokedGrantKeyFor(id: string): string {
  return `revokedGrant:${id}`;
}

function revokedSessionKeyFor(id: string): string {
  return `revokedSession:${id}`;
}

export async function revokeOidcAccount(
  repository: OidcProviderStorageRepository,
  accountId: string,
  completeHostedLogout?: (tx: DrizzleTx) => Promise<void>,
): Promise<void> {
  await repository.withMutation(async (store, tx) => {
    const grants = new Set<string>();
    const sessions: { id: string; payload: Record<string, unknown> }[] = [];
    for (const row of await store.findAccountModels(accountId)) {
      const separator = row.storageKey.indexOf(':');
      const model = row.storageKey.slice(0, separator);
      const id = row.storageKey.slice(separator + 1);
      const payload = row.payload as Record<string, unknown>;
      if (model === 'Grant') grants.add(id);
      if (grantable.has(model) && typeof payload.grantId === 'string') {
        grants.add(payload.grantId);
      }
      if (model === 'Session') sessions.push({ id, payload });
    }
    for (const id of grants) {
      await revokeGrant(store, id);
      await store.delete(`Grant:${id}`);
    }
    for (const { id, payload } of sessions) {
      await store.set(revokedSessionKeyFor(id), true);
      await store.delete(`Session:${id}`);
      await removeSecondaryIndexes(store, id, payload);
    }
    await completeHostedLogout?.(tx);
  });
}

function sessionUidKeyFor(id: string): string {
  return `sessionUid:${id}`;
}

function userCodeKeyFor(userCode: string): string {
  return `userCode:${userCode}`;
}

function storageOptions(
  expiresIn: number | undefined,
  clockTolerance: number,
): number | undefined {
  if (typeof expiresIn === 'number') {
    return (expiresIn + clockTolerance) * 1000;
  }

  return undefined;
}

function getGrantMembers(
  store: OidcStorageMutation,
  grantId: string,
): Promise<Map<string, number>> {
  return store.get(grantKeyFor(grantId)).then((stored) => {
    if (stored instanceof Map) {
      return stored;
    }

    return new Map(
      [...((stored as Map<string, number> | undefined) ?? [])].map((key) => [
        key,
        Infinity,
      ]),
    );
  });
}

async function setGrantMembers(
  store: OidcStorageMutation,
  grantId: string,
  members: Map<string, number>,
): Promise<void> {
  const now = Date.now();
  for (const [key, expiresAt] of members) {
    if (expiresAt <= now) {
      members.delete(key);
    }
  }

  const grantKey = grantKeyFor(grantId);
  if (members.size === 0) {
    await store.delete(grantKey);
    return;
  }

  const expiresAt = Math.max(...members.values());
  const maxAge =
    Number.isFinite(expiresAt) && expiresAt > now ? expiresAt - now : undefined;
  await store.set(grantKey, members, maxAge);
}

async function removeSecondaryIndexes(
  store: OidcStorageMutation,
  id: string,
  payload: Record<string, unknown>,
): Promise<void> {
  if (typeof payload.uid === 'string') {
    const sessionUidKey = sessionUidKeyFor(payload.uid);
    if ((await store.get(sessionUidKey)) === id) {
      await store.delete(sessionUidKey);
    }
  }

  if (typeof payload.userCode === 'string') {
    const userCodeKey = userCodeKeyFor(payload.userCode);
    if ((await store.get(userCodeKey)) === id) {
      await store.delete(userCodeKey);
    }
  }
}

async function removeIndexes(
  store: OidcStorageMutation,
  model: string,
  id: string,
  key: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await removeSecondaryIndexes(store, id, payload);

  if (grantable.has(model) && typeof payload.grantId === 'string') {
    const members = await getGrantMembers(store, payload.grantId);
    members.delete(key);
    await setGrantMembers(store, payload.grantId, members);
  }
}

async function revokeGrant(store: OidcStorageMutation, grantId: string): Promise<void> {
  const grantKey = grantKeyFor(grantId);
  // Retain the tombstone even when no members exist. Grant identifiers
  // are never reissued; cleanup requires a separately verified policy.
  await store.set(revokedGrantKeyFor(grantId), true);
  const members = await getGrantMembers(store, grantId);
  // Recover legacy orphan rows from the former non-atomic index.
  const keys = new Set([
    ...members.keys(),
    ...await store.findGrantKeys(grantId, [...grantable]),
  ]);
  for (const token of keys) {
    const payload = await store.get(token);
    if (!payload || typeof payload !== 'object') {
      await store.delete(token);
      continue;
    }
    const record = payload as Record<string, unknown>;
    // A stale index must not remove a token belonging to another grant.
    if (record.grantId !== grantId ||
        !grantable.has(token.slice(0, token.indexOf(':')))) continue;
    await store.delete(token);
    await removeSecondaryIndexes(store, token.slice(token.indexOf(':') + 1), record);
  }
  await store.delete(grantKey);

}

function epochTime(): number {
  return Math.floor(Date.now() / 1000);
}

export class OidcPostgresAdapter {
  constructor(
    private readonly model: string,
    private readonly store: OidcProviderStorageRepository,
    private readonly clockTolerance = 0,
  ) {}

  key(id: string): string {
    return `${this.model}:${id}`;
  }

  async destroy(id: string): Promise<void> {
    await this.store.withMutation(async (store) => {
      const key = this.key(id);
      const payload = await store.get(key);
      await store.delete(key);

    if (payload && typeof payload === 'object') {
      await removeIndexes(
        store,
        this.model,
        id,
        key,
        payload as Record<string, unknown>,
      );
    }
    });
  }

  async consume(id: string): Promise<void> {
    const consumed = await this.store.withMutation(async (store) => {
      const key = this.key(id);
      if (await store.consume(key, epochTime())) return true;

      // The provider may have read the unused token before another request
      // consumed it. Revoke that family inside the same transaction.
      if (this.model === 'RefreshToken') {
        const existing = await store.get(key);
        if (existing && typeof existing === 'object') {
          const record = existing as Record<string, unknown>;
          if (Object.hasOwn(record, 'consumed') && typeof record.grantId === 'string') {
            await revokeGrant(store, record.grantId);
            await store.delete(`Grant:${record.grantId}`);
          }
        }
      }
      return false;
    });

    if (!consumed) {
      // Throw only after commit, otherwise replay revocation rolls back.
      const { errors } = (await import('oidc-provider')) as {
        errors: { InvalidGrant: new (detail: string) => Error };
      };
      throw new errors.InvalidGrant('OIDC model missing, expired or already consumed');
    }
  }

  async find(id: string): Promise<unknown> {
    const payload = await this.store.get(this.key(id));
    if (this.model === 'Session' && await this.store.get(revokedSessionKeyFor(id))) {
      return undefined;
    }
    const grantId = this.model === 'Grant' ? id :
      grantable.has(this.model) && payload && typeof payload === 'object'
        ? (payload as Record<string, unknown>).grantId : undefined;
    if (typeof grantId === 'string' && await this.store.get(revokedGrantKeyFor(grantId))) {
      return undefined;
    }
    return payload;
  }

  async findByUid(uid: string): Promise<unknown> {
    const id = await this.store.get(sessionUidKeyFor(uid));
    if (typeof id !== 'string') {
      return undefined;
    }

    const payload = await this.find(id);
    return payload && typeof payload === 'object' && (payload as Record<string, unknown>).uid === uid ? payload : undefined;
  }

  async findByUserCode(userCode: string): Promise<unknown> {
    const id = await this.store.get(userCodeKeyFor(userCode));
    if (typeof id !== 'string') {
      return undefined;
    }

    const payload = await this.find(id);
    return payload && typeof payload === 'object' && (payload as Record<string, unknown>).userCode === userCode ? payload : undefined;
  }

  async upsert(
    id: string,
    payload: Record<string, unknown>,
    expiresIn?: number,
  ): Promise<void> {
    await this.store.withMutation(async (store) => {
      const key = this.key(id);
      const maxAge = storageOptions(expiresIn, this.clockTolerance);
      if (this.model === 'Session' && await store.get(revokedSessionKeyFor(id))) {
        throw new Error('OIDC session has been revoked');
      }
      const grantId = this.model === 'Grant' ? id : payload.grantId;
      if ((this.model === 'Grant' || grantable.has(this.model)) &&
          typeof grantId === 'string' &&
          await store.get(revokedGrantKeyFor(grantId))) {
        throw new Error('OIDC grant has been revoked');
      }
      const previous = await store.get(key);
      // A stale model save must not undo an earlier atomic consumption.
      if (previous && typeof previous === 'object' && Object.hasOwn(previous, 'consumed')) {
        payload = { ...payload, consumed: (previous as Record<string, unknown>).consumed };
      }

      if (previous && typeof previous === 'object') {
        await removeIndexes(
          store,
          this.model,
          id,
          key,
          previous as Record<string, unknown>,
        );
      }

      if (this.model === 'Session' && typeof payload.uid === 'string') {
        await store.set(sessionUidKeyFor(payload.uid), id, maxAge);
      }

      const { userCode } = payload;
      if (grantable.has(this.model) && typeof grantId === 'string') {
        const members = await getGrantMembers(store, grantId);
        const expiresAt =
          typeof expiresIn === 'number'
            ? Date.now() + (expiresIn + this.clockTolerance) * 1000
            : Infinity;
        members.set(key, expiresAt);
        await setGrantMembers(store, grantId, members);
      }

      if (typeof userCode === 'string') {
        await store.set(userCodeKeyFor(userCode), id, maxAge);
      }

      await store.set(key, payload, maxAge);
    });
  }

  async revokeByGrantId(grantId: string): Promise<void> {
    await this.store.withMutation((store) => revokeGrant(store, grantId));
  }
}
