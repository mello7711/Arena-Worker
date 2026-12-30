// Cadence taken from the supplied Arena-numeric-5.7.6/controller.js.
// probeDelay/cardDelay honor the user-configured interval: 0 = no wait,
// >0 = configured base + 0~4s humanized jitter (base 3000 keeps the legacy 3~7s cadence).
export const NUMERIC_REPLY_TIMEOUT_MS = 360_000;
export function readyDelay(random = Math.random) { return 1500 + Math.floor(random() * 2000); }
export function probeDelay(intervalMs = 0, random = Math.random) {
  const base = Math.max(0, Math.min(60_000, Number(intervalMs) || 0));
  return base > 0 ? base + Math.floor(random() * 4000) : 0;
}
export function cardDelay(base, random = Math.random) {
  const b = Math.max(0, Math.min(60_000, Number(base) || 0));
  return b > 0 ? b + Math.floor(random() * 4000) : 0;
}
