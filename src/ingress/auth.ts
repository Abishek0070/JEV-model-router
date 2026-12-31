export function gatewayKeys(): string[] {
  return (process.env.GATEWAY_API_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean);
}

export function checkAuth(header: string | undefined): boolean {
  const keys = gatewayKeys();
  if (keys.length === 0) return true; // dev-open
  if (!header) return false;
  const token = header.replace(/^Bearer\s+/i, "").trim();
  return keys.includes(token);
}

// Minimal in-memory quota: 60 req/min per key (or per IP when open).
const LIMIT = 60;
const WINDOW_MS = 60_000;
export const hits = new Map<string, number[]>();
let lastSweep = 0;

export function checkQuota(id: string): boolean {
  const now = Date.now();
  if (now - lastSweep >= WINDOW_MS) {
    for (const [k, times] of hits) if (now - times[times.length - 1] >= WINDOW_MS) hits.delete(k);
    lastSweep = now;
  }
  const arr = (hits.get(id) || []).filter((t) => now - t < WINDOW_MS);
  const allowed = arr.length < LIMIT;
  if (allowed) arr.push(now);
  hits.set(id, arr);
  return allowed;
}
