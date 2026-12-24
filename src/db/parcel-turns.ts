import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { CompanyDatabase } from './client';
import { parcelTurns } from './schema';

const FIVE_MINUTES_FROM_NOW = sql`now() + interval '5 minutes'`;

const heldBy = (companyId: number, doIds: string[], holder: string) =>
  and(eq(parcelTurns.companyId, companyId), inArray(parcelTurns.deliveryOrderId, doIds), eq(parcelTurns.holder, holder));

/** Takes the turn of each DO that nobody is working on, for 5 minutes. Answers the DOs it got; someone else has the others (D24). */
export async function takeTurns(db: CompanyDatabase, companyId: number, doIds: string[], holder: string): Promise<string[]> {
  const taken = await db
    .insert(parcelTurns)
    .values(doIds.toSorted().map((deliveryOrderId) => ({ companyId, deliveryOrderId, holder, expiresAt: FIVE_MINUTES_FROM_NOW })))
    .onConflictDoUpdate({
      target: [parcelTurns.companyId, parcelTurns.deliveryOrderId],
      set: { holder, expiresAt: FIVE_MINUTES_FROM_NOW },
      setWhere: sql`${parcelTurns.expiresAt} < now()`,
    })
    .returning({ doId: parcelTurns.deliveryOrderId })
    .prepare('take_turns')
    .execute();
  return taken.map(({ doId }) => doId);
}

const lockTurns = (db: CompanyDatabase, companyId: number, doIds: string[], holder: string) =>
  db.select({ doId: parcelTurns.deliveryOrderId }).from(parcelTurns).where(heldBy(companyId, doIds, holder)).orderBy(asc(parcelTurns.deliveryOrderId)).for('update').prepare('lock_turns').execute();

/** Keeps the turns for 5 more minutes, and holds them until the transaction ends. It throws when one was lost, so nothing is saved over someone else's work. */
export async function keepTurns(db: CompanyDatabase, companyId: number, doIds: string[], holder: string): Promise<void> {
  const held = await lockTurns(db, companyId, doIds, holder);
  if (held.length < doIds.length) throw new Error('someone else took the turn of a parcel');
  await db.update(parcelTurns).set({ expiresAt: FIVE_MINUTES_FROM_NOW }).where(heldBy(companyId, doIds, holder)).prepare('keep_turns').execute();
}

/** Gives the turns back. */
export async function releaseTurns(db: CompanyDatabase, companyId: number, doIds: string[], holder: string): Promise<void> {
  await lockTurns(db, companyId, doIds, holder);
  await db.delete(parcelTurns).where(heldBy(companyId, doIds, holder)).prepare('release_turns').execute();
}
