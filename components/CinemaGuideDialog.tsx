'use client';

import { Armchair, MapPin, Monitor, Building2 } from 'lucide-react';
import { CINEMA_GUIDE_URL, type CinemaGuideContent } from '@/lib/cinema-guides';

export function CinemaGuideDialog({
  name,
  address,
  guide,
  onClose,
}: {
  name: string;
  address: string;
  guide: CinemaGuideContent;
  onClose: () => void;
}) {
  return (
    <div
      className="hkm-dialog fixed inset-0 z-[60] flex items-center justify-center bg-[var(--hkm-scrim)] p-4"
      role="dialog"
      aria-modal="true"
      aria-label={name + ' 指南'}
      onClick={onClose}
    >
      <div
        className="hkm-panel hkm-dialog__panel hkm-guide flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start gap-3 border-b border-hairline px-4 py-3">
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-base font-semibold text-fg">{name}</h3>
            <p className="mt-0.5 text-xs text-fg-muted">{address}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="關閉"
            className="hkm-btn-quiet shrink-0"
          >
            關閉
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain px-4 py-5 sm:px-6">
          {guide.features && guide.features.length > 0 && (
            <section>
              <h4 className="flex items-center gap-2 text-base font-bold text-fg"><Building2 size={18} aria-hidden="true" className="text-[var(--guide-accent)]" />影院特色與設施</h4>
              <ul className="mt-2 list-disc space-y-2 pl-5 text-sm leading-relaxed text-fg-soft">
                {guide.features.map((feature) => (
                  <li key={feature}>{feature}</li>
                ))}
              </ul>
            </section>
          )}
          {guide.rooms && guide.rooms.length > 0 && (
            <section>
              <h4 className="flex items-center gap-2 text-base font-bold text-fg"><Monitor size={18} aria-hidden="true" className="text-[var(--guide-accent)]" />影廳介紹與選座</h4>
              <div className="mt-2 divide-y divide-hairline">
                {guide.rooms.map((room) => (
                  <article key={room.name} className="grid items-start gap-1 py-3 last:pb-0 sm:grid-cols-[7rem_minmax(0,1fr)] sm:gap-4">
                    <h5 className="text-[15px] font-semibold leading-6 text-fg">{room.name}</h5>
                    <div className="min-w-0 space-y-2 [overflow-wrap:anywhere]">
                    {room.description && (
                      <p className="text-sm leading-6 text-fg-soft">{room.description}</p>
                    )}
                    {room.experience && room.experience.length > 0 && (
                      <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed text-fg-soft">
                        {room.experience.map((item) => <li key={item}>{item}</li>)}
                      </ul>
                    )}
                    {room.seatTips && room.seatTips.length > 0 && (
                      <div className="flex flex-wrap items-start gap-x-2 gap-y-1 text-sm leading-6">
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--guide-tint)] px-2 text-xs font-medium leading-6 text-[var(--guide-accent)]">
                          <Armchair size={15} aria-hidden="true" />選座建議
                        </span>
                        <p className="min-w-0 flex-auto font-medium text-fg">{room.seatTips.join('；')}</p>
                      </div>
                    )}
                    </div>
                  </article>
                ))}
              </div>
            </section>
          )}
          {guide.route && (
            <section>
              <h4 className="flex items-center gap-2 text-base font-bold text-fg"><MapPin size={18} aria-hidden="true" className="text-[var(--guide-accent)]" />交通指南</h4>
              <p className="mt-2 text-sm leading-6 text-fg-soft">{guide.route}</p>
            </section>
          )}
          {guide.note && (
            <p className="rounded-xl border border-hairline px-3 py-2 text-sm leading-relaxed text-fg-muted">
              {guide.note}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-hairline px-4 py-3">
          <a
            href={CINEMA_GUIDE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="hkm-btn-ghost rounded-lg px-3 py-1.5 text-xs"
          >
            查看完整指南 ↗
          </a>
          <span className="min-w-[12rem] flex-1 text-xs leading-relaxed text-fg-muted">
            影廳及選座資料來自觀眾回饋，以現場為準。路線及圖片見完整指南。
          </span>
        </div>
      </div>
    </div>
  );
}
