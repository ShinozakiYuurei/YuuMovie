'use client';

import { Armchair, MapPin, Monitor, Building2, X } from 'lucide-react';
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
        className="hkm-panel hkm-dialog__panel hkm-guide flex max-h-[90dvh] w-full max-w-xl flex-col overflow-hidden rounded-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start gap-3 border-b border-hairline px-4 py-4 sm:px-6">
          <div className="min-w-0 flex-1">
            <h3 className="text-lg font-semibold leading-6 text-fg">{name}</h3>
            <p className="mt-1 text-xs leading-5 text-fg-muted">{address}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="關閉"
            className="-mr-2 flex size-10 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-veil-strong hover:text-fg"
          >
            <X size={20} aria-hidden="true" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6">
          {guide.features && guide.features.length > 0 && (
            <section>
              <h4 className="flex items-center gap-2 text-sm font-semibold text-fg"><Building2 size={18} aria-hidden="true" className="text-[var(--guide-accent)]" />戲院設施</h4>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-fg-soft">
                {guide.features.map((feature) => (
                  <li key={feature}>{feature}</li>
                ))}
              </ul>
            </section>
          )}
          {guide.rooms && guide.rooms.length > 0 && (
            <section>
              <h4 className="flex items-center gap-2 text-sm font-semibold text-fg"><Monitor size={18} aria-hidden="true" className="text-[var(--guide-accent)]" />影廳與選座</h4>
              <div className="mt-1 divide-y divide-hairline">
                {guide.rooms.map((room) => (
                  <article key={room.name} className="space-y-1 py-3 last:pb-0 [overflow-wrap:anywhere]">
                    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                      <h5 className="text-[15px] font-semibold leading-6 text-fg">{room.name}</h5>
                      {room.seatTips && room.seatTips.length > 0 && (
                        <p className="flex min-w-0 items-start gap-1.5 text-sm font-medium leading-6 text-[var(--guide-accent)]">
                          <Armchair size={16} className="mt-1 shrink-0" aria-hidden="true" />
                          <span className="sr-only">選座建議：</span>
                          <span>{room.seatTips.join('?')}</span>
                        </p>
                      )}
                    </div>
                    {room.description && (
                      <p className="text-sm leading-6 text-fg-soft">{room.description}</p>
                    )}
                    {room.experience && room.experience.length > 0 && (
                      <ul className="list-disc space-y-1 pl-5 text-sm leading-6 text-fg-soft">
                        {room.experience.map((item) => <li key={item}>{item}</li>)}
                      </ul>
                    )}
                  </article>
                ))}
              </div>
            </section>
          )}
          {guide.route && (
            <section>
              <h4 className="flex items-center gap-2 text-sm font-semibold text-fg"><MapPin size={18} aria-hidden="true" className="text-[var(--guide-accent)]" />交通指南</h4>
              <p className="mt-1.5 text-sm leading-6 text-fg-soft">{guide.route}</p>
            </section>
          )}
          {guide.note && (
            <p className="rounded-xl border border-hairline px-3 py-2 text-sm leading-relaxed text-fg-muted">
              {guide.note}
            </p>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-hairline px-4 py-3 sm:px-6">
          <a
            href={CINEMA_GUIDE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="hkm-btn-ghost shrink-0 rounded-lg px-3 py-2 text-xs"
          >
            查看完整指南 ↗
          </a>
          <span className="text-xs leading-5 text-fg-muted">
            觀眾分享，僅供參考。
          </span>
        </div>
      </div>
    </div>
  );
}
