'use client';

import { useLayoutEffect, useMemo, useRef, useState } from 'react';

type PosterProps = {
  src: string;
  alt: string;
  sizes: string;
  priority?: boolean;
  preview?: string | null;
  accent?: string | null;
  variants?: number[];
  detail?: boolean;
};

export function PosterImage(props: PosterProps) {
  return <PosterRequest key={props.src} {...props} />;
}

function PosterRequest({ src, alt, sizes, priority, preview, accent, variants, detail }: PosterProps) {
  const image = useRef<HTMLImageElement>(null);
  const [failed, setFailed] = useState(false);
  const [cached, setCached] = useState<string>();
  const candidates = useMemo(() => variants?.map(width => src.replace('.webp', '-card' + width + '.webp')) ?? [], [src, variants]);
  const srcSet = candidates.length ? [
    ...candidates.map((url, i) => url + ' ' + variants![i] + 'w'), src + ' 800w',
  ].join(', ') : undefined;

  useLayoutEffect(() => {
    const img = image.current;
    if (img?.complete && !img.naturalWidth) setFailed(true);
    if (!detail || img?.complete) return;
    try {
      const previous = sessionStorage.getItem('hkm-poster');
      if (previous && [src, ...candidates].some(url => new URL(url, location.href).href === previous)) {
        setCached(previous);
      }
    } catch { /* Storage may be disabled. */ }
  }, [src, detail, candidates]);

  return (
    <div className="absolute inset-0 overflow-hidden" style={{ backgroundColor: accent ?? 'var(--hkm-skeleton-b)' }}>
      {preview && <div className="hkm-poster-preview" style={{ backgroundImage: 'url(' + preview + ')' }} />}
      {cached && <img className="absolute inset-0 size-full object-cover" src={cached} alt="" />}
      {failed ? (
        <PosterFallback title={alt} />
      ) : (
        <img ref={image} alt={alt} className="absolute inset-0 size-full object-cover"
          data-poster-image="" sizes={sizes} srcSet={srcSet} src={src}
          loading={priority ? 'eager' : 'lazy'} fetchPriority={priority ? 'high' : undefined}
          decoding="async" onError={() => setFailed(true)} />
      )}
    </div>
  );
}

/** 缺圖與下載失敗共用同一張文字海報。 */
export function PosterFallback({ title }: { title: string }) {
  return (
    <div role="img" aria-label={title + '：暫無海報'} className="hkm-title-poster absolute inset-0 flex flex-col justify-between p-[9%]">
      <span className="text-[10px] font-bold tracking-widest opacity-75">YuuMovie</span>
      <span className="line-clamp-5 text-balance text-base font-bold leading-snug [overflow-wrap:anywhere] sm:text-xl">{title}</span>
      <span className="border-t border-current/30 pt-2 text-xs opacity-75">海報待補</span>
    </div>
  );
}
