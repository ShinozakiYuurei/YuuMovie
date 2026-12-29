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
        <div role="img" aria-label={alt + '：暫無海報'} className="absolute inset-0 grid place-items-center text-xs text-fg-muted">暫無海報</div>
      ) : (
        <img ref={image} alt={alt} className="absolute inset-0 size-full object-cover"
          data-poster-image="" sizes={sizes} srcSet={srcSet} src={src}
          loading={priority ? 'eager' : 'lazy'} fetchPriority={priority ? 'high' : undefined}
          decoding="async" onError={() => setFailed(true)} />
      )}
    </div>
  );
}
