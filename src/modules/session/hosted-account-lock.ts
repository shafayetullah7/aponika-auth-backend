import { sql } from 'drizzle-orm';
import type { DrizzleTx } from '@/_db/drizzle/types';

/** Serialize hosted session issuance with account-wide security transitions. */
export async function lockHostedAccount(tx: DrizzleTx, userId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'hosted-account:' + userId}, 0::bigint))`);
}
