/** Idempotency key for an attendance event: stable across retries. */
export function idempotencyKeyFor(eventId: string): string {
  return `evt_${eventId}`;
}

/**
 * UUID v4 event ids: the API binds `id` as a GUID, so ULIDs cannot cross the
 * wire. Randomness comes from crypto when present; Math.random is the fallback.
 */
export function uuid(): string {
  const g = globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => void } };
  const b = new Uint8Array(16);
  if (typeof g.crypto?.getRandomValues === 'function') {
    g.crypto.getRandomValues(b);
  } else {
    for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  }
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
