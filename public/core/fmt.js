/* Date and time helpers, in the hub's time zone (America/Chicago unless the hub says otherwise).
   Times from the API are epoch ms or ISO strings; dates are 'YYYY-MM-DD' in the hub's zone. */

let TZ = 'America/Chicago';
export function setTimeZone(tz) { if (tz) TZ = tz; }
export const timeZone = () => TZ;

const parts = (ms, opts) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, ...opts }).formatToParts(new Date(ms))
  .reduce((o, p) => (o[p.type] = p.value, o), {});

/** Epoch ms of anything the API gives (ms, ISO string, Date). */
export const ms = v => v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(v);

/** 'YYYY-MM-DD' of an instant in the hub's zone. */
export function dateOf(v = Date.now()) {
  const p = parts(ms(v), { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${p.year}-${p.month}-${p.day}`;
}
export const today = () => dateOf(Date.now());
/** Minutes since local midnight. */
export function minOf(v) {
  const p = parts(ms(v), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return Number(p.hour) * 60 + Number(p.minute);
}
/** Epoch ms of a wall-clock time ('YYYY-MM-DD', minutes since midnight) in the hub's zone. */
export function instant(date, min) {
  const [y, m, d] = date.split('-').map(Number);
  const want = Date.UTC(y, m - 1, d, Math.floor(min / 60), min % 60);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const p = parts(t, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const seen = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
    if (seen === want) break;
    t += want - seen;
  }
  return t;
}
export function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}
/** 0 = Sunday. */
export const weekday = date => new Date(date + 'T12:00:00Z').getUTCDay();
export const daysBetween = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000);

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WDL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MOL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const dparts = date => { const [y, m, d] = date.split('-').map(Number); return { y, m, d }; };

/** "4:30" from minutes. */
export const hm = m => { let h = Math.floor(m / 60) % 24; const mm = m % 60; h = h % 12 || 12; return h + ':' + String(mm).padStart(2, '0'); };
export const ap = m => (Math.floor(m / 60) % 24) >= 12 ? 'PM' : 'AM';
/** "4:30 PM" from minutes. */
export const t12 = m => hm(m) + ' ' + ap(m);
/** "4:00–5:15 PM" from minutes. */
export const rng = (a, b) => ap(a) === ap(b) ? `${hm(a)}–${hm(b)} ${ap(b)}` : `${t12(a)}–${t12(b)}`;
/** "1 h 10 min". */
export const dur = m => { const h = Math.floor(m / 60), x = Math.round(m % 60); return [h ? h + ' h' : '', x ? x + ' min' : ''].filter(Boolean).join(' ') || '0 min'; };
export const mmss = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

/** "4:30 PM" for an instant. */
export const time = v => t12(minOf(v));
/** "Tue" / "Tuesday" / "Dec 8" / "Tuesday, December 8". */
export const wd = date => WD[weekday(date)];
export const wdLong = date => WDL[weekday(date)];
export const short = date => { const { m, d } = dparts(date); return `${MO[m - 1]} ${d}`; };
export const long = date => { const { m, d } = dparts(date); return `${WDL[weekday(date)]}, ${MOL[m - 1]} ${d}`; };
export const monthName = date => { const { y, m } = dparts(date); return `${MOL[m - 1]} ${y}`; };
export const ordinal = n => n + (n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th');

/** "Today", "Tomorrow", "Yesterday", "Thu" (within a week ahead), else "Dec 18". */
export function dayLabel(date, base = today()) {
  const n = daysBetween(base, date);
  if (n === 0) return 'Today';
  if (n === 1) return 'Tomorrow';
  if (n === -1) return 'Yesterday';
  if (n > 1 && n < 7) return wd(date);
  return short(date);
}
/** "Fri 19th" (the owner's wording for windows). */
export const dayOrd = date => `${wd(date)} ${ordinal(dparts(date).d)}`;

/** "2 min ago", "3 h ago", "Yesterday", "Dec 6". */
export function ago(v) {
  const s = (Date.now() - ms(v)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400 && dateOf(v) === today()) return Math.floor(s / 3600) + ' h ago';
  return dayLabel(dateOf(v));
}
/** "in 3 days", "in 2 h 10 m", "now". */
export function until(v) {
  const s = (ms(v) - Date.now()) / 1000;
  if (s <= 0) return 'now';
  if (s < 3600) return `in ${Math.ceil(s / 60)} min`;
  if (s < 86400) { const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return `in ${h} h${m ? ' ' + m + ' m' : ''}`; }
  const d = Math.round(s / 86400); return `in ${d} day${d === 1 ? '' : 's'}`;
}
