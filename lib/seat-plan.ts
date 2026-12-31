export type SeatState = 'free' | 'sold' | 'blocked' | 'wheelchair' | 'unknown';
export type Seat = { number: string; state: SeatState };
export type SeatRow = { name: string; seats: (Seat | null)[] };

export function planPath({ source, id, cinemaId, bookingUrl }: Pick<import('./data').ShowRow, 'source' | 'id' | 'cinemaId' | 'bookingUrl'>) {
  if (source === 'goldenscene' && /^goldenscene-[a-f0-9-]{36}$/.test(id)) {
    return '/seat-plan/goldenscene/1/' + id.slice('goldenscene-'.length);
  }
  if (['lumen', 'broadway', 'cgv', 'cineart', 'emperor', 'cinemacity', 'bestar', 'sunbeam'].includes(source)) {
    const venue = cinemaId.slice(source.length + 1);
    const show = id.slice(source.length + 1);
    if (!/^\d{1,8}$/.test(venue) || !/^\d{1,12}$/.test(show)) return null;
    return '/seat-plan/' + source + '/' + venue + '/' + show;
  }
  if (source !== 'mcl') return null;
  if (!URL.canParse(bookingUrl)) return null;
  const url = new URL(bookingUrl);
  const ci = url.searchParams.get('ci');
  const si = url.searchParams.get('si');
  if (url.hostname !== 'www.mclcinema.com' || !ci || !si ||
      !/^\d{3}$/.test(ci) || !/^\d{1,10}$/.test(si)) return null;
  return '/seat-plan/mcl/' + ci + '/' + si;
}

function stateFor(status: string): SeatState {
  switch (status) {
    case 'Vibrate': case 'SofaLeft': case 'SofaRight':
    case 'Normal': case 'SofaAvailable': return 'free';
    case 'Sold': case 'SofaSold': return 'sold';
    case 'Wheelchair': return 'wheelchair';
    default: return 'blocked';
  }
}

// Only read the table cells. MCL's legend repeats status attributes outside the table.
// Template content remains inert and is never attached to the page.
export function parsePlan(html: string) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const tables = Array.from(template.content.querySelectorAll<HTMLTableElement>('#seatplan table.area'));
  tables.sort((a, b) => Number(a.getAttribute('RatioTop')) - Number(b.getAttribute('RatioTop')));
  const counts = { free: 0, sold: 0, blocked: 0, wheelchair: 0, unknown: 0 };
  const areas: SeatRow[][] = [];
  let width = 0;
  for (const table of tables) {
    const rows: SeatRow[] = [];
    for (const tr of Array.from(table.rows)) {
      const name = tr.getAttribute('row-name')?.trim() || '';
      const seats: SeatRow['seats'] = [];
      for (const cell of Array.from(tr.cells)) {
        if (cell.querySelector('.rowLabel')) continue;
        const img = cell.querySelector('img[status]');
        if (img) {
          const state = stateFor(img.getAttribute('status')!);
          const id = img.id || img.getAttribute('seatNum') || '';
          counts[state]++;
          seats.push({ state, number: id.startsWith(name) ? id.slice(name.length) : id });
        } else seats.push(null);
        for (let i = 1; i < cell.colSpan; i++) seats.push(null);
      }
      if (seats.length) {
        width = Math.max(width, seats.length);
        rows.push({ name, seats });
      }
    }
    if (rows.length) areas.push(rows);
  }
  if (!Object.values(counts).some(Boolean)) throw new Error('Missing seat data');
  if (areas.length > 1) {
    // VIP auditoria use several side-by-side tables with overlapping row labels.
    const columns = Number(html.match(/totalNumberOfColumns *= *([0-9]+)/)?.[1]);
    if (columns > 0 && columns <= 200 && areas.length === tables.length) {
      const merged = new Map<string, SeatRow>();
      for (const [i, area] of areas.entries()) {
        const left = Math.round(Number(tables[i].getAttribute('RatioLeft')) * columns);
        for (const row of area) {
          if (!row.name && !row.seats.some(Boolean)) continue;
          const line = merged.get(row.name) ?? { name: row.name, seats: Array(columns).fill(null) };
          row.seats.forEach((seat, index) => { if (seat) line.seats[left + index] = seat; });
          merged.set(row.name, line);
        }
      }
      const rows = Array.from(merged.values()).sort((a,b) => a.name.localeCompare(b.name));
      if (rows.reduce((n,r) => n + r.seats.filter(Boolean).length, 0) === Object.values(counts).reduce((a,b) => a+b)) {
        return { areas: [rows], width: Math.max(...rows.map(r => r.seats.length)), counts, simplified: false };
      }
    }
  }
  return { areas, width, counts, simplified: false };
}

export function parseSeatRows(body: string) {
  const { areas, simplified, house } = JSON.parse(body) as { areas: SeatRow[][]; simplified: boolean; house?: string };
  const counts = { free: 0, sold: 0, blocked: 0, wheelchair: 0, unknown: 0 };
  let width = 0;
  for (const area of areas) for (const row of area) {
    width = Math.max(width, row.seats.length);
    for (const seat of row.seats) {
      if (!seat) continue;
      if (!Object.hasOwn(counts, seat.state)) throw new Error('Invalid seat');
      counts[seat.state]++;
    }
  }
  if (!Object.values(counts).some(Boolean)) throw new Error('Missing seat data');
  return { areas, width, counts, simplified, house };
}
