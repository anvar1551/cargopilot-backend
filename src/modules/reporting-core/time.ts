export function reportingError(message: string, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}
export function validateTimezone(value: unknown): string {
  if (typeof value !== 'string' || value.length > 80 || !value.trim() || /^[+-]/.test(value)) throw reportingError('Select an IANA reporting timezone');
  try { return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone; }
  catch { throw reportingError('Invalid reporting timezone'); }
}
export function localDate(at: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  return ['year','month','day'].map(k => parts.find(p => p.type === k)!.value).join('-');
}
// Find the actual first instant of a local calendar date, including DST changes.
// Date ordering is monotonic over this bounded window; no assumed 24h day.
export function startOfDate(date: string, timezone: string) {
  const approximate = Date.parse(date + 'T00:00:00Z');
  let low = approximate - 36 * 3600000, high = approximate + 36 * 3600000;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (localDate(new Date(mid), timezone) < date) low = mid; else high = mid;
  }
  return new Date(high);
}
export function reportingDay(asOf: Date, timezone: string) {
  const day = localDate(asOf, timezone), next = new Date(day + 'T12:00:00Z');
  next.setUTCDate(next.getUTCDate() + 1);
  return { day, start: startOfDate(day, timezone), end: startOfDate(next.toISOString().slice(0,10), timezone) };
}
