import { sql } from 'drizzle-orm';
import { db } from '../db/client.js';
export async function lockPlayerTx(tx, playerId) {
    await tx.execute(sql `SELECT pg_advisory_xact_lock(hashtext(${playerId})::bigint)`);
}
export async function lockPlayersTx(tx, playerIds) {
    const sorted = [...new Set(playerIds.filter(Boolean))].sort();
    for (const playerId of sorted) {
        await lockPlayerTx(tx, playerId);
    }
}
export async function withPlayerLock(playerId, fn) {
    return db.transaction(async (tx) => {
        await lockPlayerTx(tx, playerId);
        return fn(tx);
    });
}
export async function withPlayersLock(playerIds, fn) {
    return db.transaction(async (tx) => {
        await lockPlayersTx(tx, playerIds);
        return fn(tx);
    });
}
