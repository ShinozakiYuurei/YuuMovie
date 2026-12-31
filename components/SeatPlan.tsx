'use client';

import { useEffect, useId, useState } from 'react';
import type { ShowRow } from '@/lib/data';
import { parsePlan, planPath, parseSeatRows, type SeatState } from '@/lib/seat-plan';
import styles from './SeatPlan.module.css';

const labels = { free: '可選', sold: '已售', blocked: '不可選', wheelchair: '輪椅位', unknown: '狀態未提供' };
type Plan = ReturnType<typeof parsePlan> & { house?: string };

function MapView({ plan, zoom }: { plan: Plan; zoom: boolean }) {
  const width = plan.width + 2;
  const height = plan.areas.reduce((n, area) => n + area.length + 0.5, 0) - 0.5;
  let y = 0;
  return (
    <div className={styles.viewport} role="region" aria-label="座位分佈，可捲動查看" tabIndex={0}>
      <div className={styles.chart} style={{
        width: zoom ? width * 32 : '100%',
        maxWidth: zoom ? undefined : 'min(' + width * 27 + 'px, calc((var(--map-height) - 34px) * ' + width / height + '))',
      }}>
        <div className={styles.screen}>銀幕</div>
        <svg viewBox={'0 0 ' + width * 28 + ' ' + height * 28} className={styles.map}>
          {plan.areas.map((area, index) => {
            if (index) y += 0.5;
            return area.map(({ name, seats }, row) => (
              <g key={index + '-' + row} transform={'translate(0 ' + 28 * y++ + ')'}>
                <text x="14" y="15">{name}</text>
                <text x={width * 28 - 14} y="15">{name}</text>
                {seats.map((seat, column) => {
                  if (!seat) return null;
                  const { state, number } = seat;
                  const description = name + number + ' ' + labels[state];
                  return (
                    <g key={column} transform={'translate(' + 28 * (column + (width - seats.length) / 2) + ' 0)'}
                       className={styles[state]} role="img" aria-label={description}>
                      <title>{description}</title>
                      <rect x="2.5" y="2.5" width="23" height="23" rx="6" />
                      <text x="14" y="15">{state === 'sold' ? '×' : state === 'blocked' ? '–' : state === 'wheelchair' ? '♿︎' : number}</text>
                    </g>
                  );
                })}
              </g>
            ));
          })}
        </svg>
      </div>
    </div>
  );
}

export function SeatPlan({ row }: { row: ShowRow }) {
  const path = planPath(row);
  const [result, setResult] = useState<Plan | 'error' | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(true);
  const [zoom, setZoom] = useState(false);
  const id = useId();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    let active = true;
    fetch(path, { signal: controller.signal, credentials: 'omit', redirect: 'error' })
      .then(response => {
        if (!response.ok) throw new Error('Seat plan unavailable');
        return response.text();
      })
      .then(html => { if (active) setResult(path.startsWith('/seat-plan/mcl/') ? parsePlan(html) : parseSeatRows(html)); })
      .catch(() => { if (active) setResult('error'); })
      .finally(() => window.clearTimeout(timeout));
    return () => { active = false; window.clearTimeout(timeout); controller.abort(); };
  }, [path, attempt]);

  if (row.source === 'lux') {
    return <p className={styles.note}>寶石戲院只設現場售票，由票房人手劃位。餘座請致電查詢。</p>;
  }
  if (!path) {
    const total = row.seats;
    const free = total && row.remainRate != null ? Math.round(total * row.remainRate) : null;
    return <p className={styles.note}>{free != null ? '全廳 ' + total + ' 席 · 約餘 ' + free + ' 席 · ' : ''}座位分佈請查閱院線購票頁</p>;
  }
  if (result === 'error') return (
    <div className={styles.note}>暫未能載入座位圖，請以院線為準
      <button type="button" onClick={() => { setResult(null); setAttempt(a => a + 1); }}>重試</button>
    </div>
  );
  const layoutOnly = result && result.counts.unknown > 0 && !result.counts.free && !result.counts.sold;
  return (
    <section className={styles.panel} aria-label="影廳座位">
      <div className={styles.head}>
        <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          {row.houseName || result?.house || '影廳'} 座位圖 <span aria-hidden>{open ? '⌄' : '⌃'}</span>
        </button>
        {result && open && <button type="button" onClick={() => setZoom(!zoom)}>{zoom ? '還原' : '放大'}</button>}
      </div>
      {result && <div className={styles.legend}>
        {(Object.keys(labels) as SeatState[]).filter(k => result.counts[k] || (!layoutOnly && (k === 'free' || k === 'sold'))).map(k => (
          <span key={k} className={styles[k]}><i aria-hidden />{labels[k]} <b>{result.counts[k]}</b></span>
        ))}
      </div>}
      <div id={id} hidden={!open}>
        {result ? <MapView plan={result} zoom={zoom} /> : <div className={styles.loading}>正在載入座位圖…</div>}
        <p className={styles.caption}>{layoutOnly ? '僅顯示座位分佈，已售及可選座位請於院線購票頁查閱。' :
            row.source === 'goldenscene' ? '座位資料來自 HK Movie，或有約 15 分鐘延遲，請以院線為準。' :
            (result?.simplified ? '按座號排列，通道以院線為準。' : '') + '座位狀態或有延遲，請於院線購票頁選座。'}</p>
      </div>
    </section>
  );
}
