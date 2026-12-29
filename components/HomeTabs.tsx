'use client';

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';

const tabs = ['現正上映', '即將上映'];

export function HomeTabs({ showing, upcoming }: { showing: ReactNode; upcoming: ReactNode }) {
  const [active, setActive] = useState(0);
  const [portrait, setPortrait] = useState(false);
  const buttons = useRef<HTMLButtonElement[]>([]);
  useLayoutEffect(() => {
    if (history.state?.homeTab === 1) setActive(1);
    const orientation = window.matchMedia('(orientation: portrait)');
    const update = () => setPortrait(orientation.matches);
    update();
    orientation.addEventListener('change', update);
    return () => orientation.removeEventListener('change', update);
  }, []);

  function select(index: number) {
    setActive(index);
    history.replaceState({ ...history.state, homeTab: index }, '');
  }

  return (
    <section className="hkm-home" data-tab={active}>
      <div className="hkm-home-header">
        <div role="tablist" aria-label="上映狀態" className="hkm-home-tabs">
          {tabs.map((label, index) => (
            <button key={label} type="button" role="tab" id={'home-tab-' + index}
              ref={el => { if (el) buttons.current[index] = el; }}
              aria-selected={active === index} aria-controls={'home-panel-' + index}
              tabIndex={active === index ? 0 : -1} onClick={() => select(index)}
              onKeyDown={event => {
                const key = event.key;
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
                event.preventDefault();
                const next = key === 'Home' ? 0 : key === 'End' ? 1 : 1 - index;
                select(next);
                buttons.current[next].focus();
              }}>
              {label}
            </button>
          ))}
        </div>
        <Link href={active ? '/upcoming/' : '/showing/'} className="hkm-home-all">
          查看全部 <span aria-hidden>→</span>
        </Link>
      </div>
      <div className="hkm-home-panels">
        {[showing, upcoming].map((content, index) => (
          <section key={index} role={portrait ? 'tabpanel' : undefined} id={'home-panel-' + index}
            aria-labelledby={(portrait ? 'home-tab-' : 'home-title-') + index}
            aria-hidden={portrait && active !== index} inert={portrait && active !== index}>
            <div className="hkm-section-bar hkm-home-section-bar">
              <h2 id={'home-title-' + index} className="flex items-baseline gap-2.5 text-lg font-bold tracking-tight text-fg sm:text-xl">
                {tabs[index]}
                <span className="hidden text-xs font-normal text-fg-dim sm:inline">
                  {index ? 'Coming soon' : 'Now Showing'}
                </span>
              </h2>
              <Link href={index ? '/upcoming/' : '/showing/'} className="hkm-cta-link">
                查看全部 <span aria-hidden>→</span>
              </Link>
            </div>
            {content}
          </section>
        ))}
      </div>
    </section>
  );
}
