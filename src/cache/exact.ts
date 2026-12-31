import crypto from "node:crypto";
import type { ChatRequest, ProviderResult } from "../types.js";

type Entry = { result: ProviderResult & { provider: string; model: string; tier?: string; confidence?: number }; expiresAt: number };

const MAX_ENTRIES = 1000;
const store = new Map<string, Entry>();

// caller keeps one gateway key's answers from being served to another. The
// in-process library has no caller, so it leaves it empty.
export function exactKey(req: ChatRequest, route: string, caller = ""): string {
  const norm = JSON.stringify({
    caller,
    model: req.model ?? null,
    route,
    m: req.messages,
    t: req.temperature ?? 1,
    mt: req.max_tokens ?? null,
    tp: req.top_p ?? null,
    s: req.stop ?? null,
    seed: req.seed ?? null,
    tools: req.tools ?? null,
    tc: req.tool_choice ?? null,
    rf: req.response_format ?? null,
  });
  return crypto.createHash("sha256").update(norm).digest("hex");
}

export function exactGet(key: string): Entry["result"] | null {
  const e = store.get(key);
  if (!e) return null;
  if (Date.now() > e.expiresAt) {
    store.delete(key);
    return null;
  }
  return e.result;
}

export function exactSet(key: string, result: Entry["result"], ttlMs: number): void {
  store.delete(key); // re-insert last, so the first key is always the oldest
  store.set(key, { result, expiresAt: Date.now() + ttlMs });
  if (store.size > MAX_ENTRIES) store.delete(store.keys().next().value!);
}
