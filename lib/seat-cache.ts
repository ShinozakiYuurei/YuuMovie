import { parsePlan, parseSeatRows } from './seat-plan';

export type Snapshot = { plan: Omit<ReturnType<typeof parseSeatRows>, 'house'> & { house?: string }; at: number; refreshAt: number; expiresAt: number; stale: boolean };
const cache = new Map<string, Snapshot>();
const pending = new Map<string, Promise<Snapshot>>();

export function recent(path: string | null) {
  const item = path ? cache.get(path) : undefined;
  return item && Date.now() < item.expiresAt ? item : null;
}

export function requestSeat(path: string): Promise<Snapshot> {
  const hit = recent(path);
  if (hit && hit.refreshAt > Date.now()) return Promise.resolve(hit);
  const running = pending.get(path);
  if (running) return running;
  const task = fetch(path, { credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(/^\/seat-plan\/(cineart|cgv)\//.test(path) ? 29000 : path.startsWith('/seat-plan/broadway/') ? 21000 : 15000) })
    .then(async response => {
      if (!response.ok) throw Error('Seat plan unavailable');
      const body = await response.text();
      const plan = path.startsWith('/seat-plan/mcl/') ? parsePlan(body) : parseSeatRows(body);
      const age = Number(response.headers.get('X-Seat-Age') || 0) + Number(response.headers.get('Age') || 0);
      const at = Date.now() - age * 1000;
      const refreshAt = at + Number(response.headers.get('X-Seat-TTL') || 30) * 1000;
      const expiresAt = at + Number(response.headers.get('X-Seat-Max-Age') ?? 60) * 1000;
      if (expiresAt <= Date.now()) throw Error('Expired plan');
      const stale = response.headers.get('X-Seat-Cache')?.startsWith('STALE') || refreshAt <= Date.now();
      const item = { plan, at, refreshAt, expiresAt, stale };
      cache.delete(path);
      if (cache.size >= 40) cache.delete(cache.keys().next().value!);
      cache.set(path, item);
      return item;
    }).finally(() => { pending.delete(path); schedule(); });
  pending.set(path, task);
  return task;
}

function restricted() {
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return conn?.saveData || conn?.effectiveType?.includes('2g');
}

export function warmSeat(path: string | null) {
  if (!path || document.hidden || restricted() || pending.size >= 2 || pending.has(path) || recent(path)) return;
  if (budgetDelay()) return;
  warmed.push(Date.now());
  void requestSeat(path).catch(() => {});
}

// One observer for all cards. Only warm a few stationary, visible sessions per minute.
let observer: IntersectionObserver | undefined;
const visible = new Map<Element, string>();
const paths = new WeakMap<Element, string>();
let timer: number | undefined;
let warmed: number[] = [];
function budgetDelay() {
  const now = Date.now();
  warmed = warmed.filter(t => now - t < 60000);
  return warmed.length >= 6 ? warmed[0] + 60000 - now : 0;
}
function schedule() {
  window.clearTimeout(timer);
  if (visible.size && !document.hidden && pending.size < 2) {
    timer = window.setTimeout(pump, Math.max(350, budgetDelay()));
  }
}
function pump() {
  if (budgetDelay()) return schedule();
  if (document.hidden || pending.size >= 2 || restricted()) return;
  for (const [element, path] of visible) {
    visible.delete(element);
    if (recent(path) || pending.has(path)) continue;
    warmSeat(path);
    schedule();
    break;
  }
}
let observed = 0;
export function observeSeat(element: Element, path: string) {
  if (restricted() || !('IntersectionObserver' in window)) return;
  observer ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      const key = paths.get(entry.target);
      if (entry.intersectionRatio >= 0.6 && key) visible.set(entry.target, key);
      else visible.delete(entry.target);
    }
    schedule();
  }, { threshold: 0.6 });
  if (++observed === 1) document.addEventListener('visibilitychange', schedule);
  paths.set(element, path);
  observer.observe(element);
  return () => {
    observer?.unobserve(element);
    visible.delete(element);
    paths.delete(element);
    if (--observed === 0) {
      document.removeEventListener('visibilitychange', schedule);
      window.clearTimeout(timer);
      observer?.disconnect();
      observer = undefined;
    }
  };
}
