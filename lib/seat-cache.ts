import { parsePlan, parseSeatRows } from './seat-plan';

export type Snapshot = { plan: Omit<ReturnType<typeof parseSeatRows>, 'house'> & { house?: string }; at: number; refreshAt: number };
const cache = new Map<string, Snapshot>();
const pending = new Map<string, Promise<Snapshot>>();

export function recent(path: string | null) {
  const item = path ? cache.get(path) : undefined;
  return item && Date.now() - item.at < 60000 ? item : null;
}

export function requestSeat(path: string): Promise<Snapshot> {
  const hit = recent(path);
  if (hit && hit.refreshAt > Date.now()) return Promise.resolve(hit);
  const running = pending.get(path);
  if (running) return running;
  const task = fetch(path, { credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(9500) })
    .then(async response => {
      if (!response.ok) throw Error('Seat plan unavailable');
      const body = await response.text();
      const plan = path.startsWith('/seat-plan/mcl/') ? parsePlan(body) : parseSeatRows(body);
      const age = Number(response.headers.get('X-Seat-Age') || 0) + Number(response.headers.get('Age') || 0);
      const at = Date.now() - age * 1000;
      const refreshAt = at + Number(response.headers.get('X-Seat-TTL') || 30) * 1000;
      const item = { plan, at, refreshAt };
      cache.delete(path);
      if (cache.size >= 40) cache.delete(cache.keys().next().value!);
      cache.set(path, item);
      return item;
    }).finally(() => pending.delete(path));
  pending.set(path, task);
  return task;
}

function restricted() {
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return conn?.saveData || conn?.effectiveType?.includes('2g');
}

export function warmSeat(path: string | null) {
  if (path && !restricted() && pending.size < 3) void requestSeat(path).catch(() => {});
}

// One observer for all cards. Only warm a few stationary, visible sessions per minute.
let observer: IntersectionObserver | undefined;
const visible = new Map<Element, string>();
const paths = new WeakMap<Element, string>();
let timer: number | undefined;
let warmed: number[] = [];
function pump() {
  if (document.hidden || pending.size >= 2) return;
  warmed = warmed.filter(t => Date.now() - t < 60000);
  if (warmed.length >= 6) return;
  for (const [element, path] of visible) {
    visible.delete(element);
    if (recent(path) || pending.has(path)) continue;
    warmed.push(Date.now());
    warmSeat(path);
    if (visible.size) timer = window.setTimeout(pump, 450);
    break;
  }
}
export function observeSeat(element: Element, path: string) {
  if (restricted() || !('IntersectionObserver' in window)) return;
  observer ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      const key = paths.get(entry.target);
      if (entry.intersectionRatio >= 0.6 && key) visible.set(entry.target, key);
      else visible.delete(entry.target);
    }
    window.clearTimeout(timer);
    if (visible.size) timer = window.setTimeout(pump, 350);
  }, { threshold: 0.6 });
  paths.set(element, path);
  observer.observe(element);
  return () => {
    observer?.unobserve(element);
    visible.delete(element);
    paths.delete(element);
  };
}
