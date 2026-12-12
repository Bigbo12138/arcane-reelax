export function parseOffsetCursor(cursor) {
    const raw = String(cursor ?? '').trim();
    if (!raw)
        return 0;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
}
export function paginateSlice(all, cursor, limit) {
    const safeLimit = Math.max(1, limit);
    const offset = parseOffsetCursor(cursor);
    const items = all.slice(offset, offset + safeLimit);
    const nextCursor = offset + safeLimit < all.length ? String(offset + safeLimit) : null;
    return { items, offset, nextCursor };
}
export function finalizePage(rowsPlusOne, offset, limit) {
    const hasMore = rowsPlusOne.length > limit;
    const items = hasMore ? rowsPlusOne.slice(0, limit) : rowsPlusOne;
    return { items, nextCursor: hasMore ? String(offset + items.length) : null };
}
