'use client';

import { useEffect, useRef, useState } from 'react';
import { preload } from 'react-dom';

type PosterProps = {
  src: string;
  alt: string;
  sizes: string;
  className?: string;
  priority?: boolean;
  preview?: string | null;
  accent?: string | null;
};

export function PosterImage(props: PosterProps) {
  return <PosterRequest key={props.src} {...props} />;
}

function PosterRequest({ src, alt, sizes, className, priority, preview, accent }: PosterProps) {
  const [state, setState] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const image = useRef<HTMLImageElement>(null);
  useEffect(() => {
    // 缓存命中或请求失败时，事件可能早于 hydration。
    const img = image.current;
    if (img?.complete) setState(img.naturalWidth ? 'loaded' : 'failed');
  }, []);
  if (state === 'failed') {
    return (
      <div role="img" aria-label={alt + '：暫無海報'} className="absolute inset-0 grid place-items-center text-xs text-fg-muted">
        暫無海報
      </div>
    );
  }
  if (priority) preload(src, { as: 'image', fetchPriority: 'high' });

  return (
    <>
      <div
        aria-hidden
        className="hkm-skeleton absolute inset-0"
        style={{ backgroundColor: accent ?? 'var(--hkm-skeleton-b)' }}
      >
        {preview && <div className="hkm-poster-preview" style={{ backgroundImage: 'url(' + preview + ')' }} />}
      </div>
      <img
        ref={image}
        src={src}
        alt={alt}
        sizes={sizes}
        className={className}
        data-poster-state={state}
        loading={priority ? 'eager' : 'lazy'}
        fetchPriority={priority ? 'high' : undefined}
        decoding="async"
        onLoad={() => setState('loaded')}
        onError={() => setState('failed')}
      />
    </>
  );
}
