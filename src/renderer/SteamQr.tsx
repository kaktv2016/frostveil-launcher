import React, {useEffect, useRef} from 'react';
import type {Language} from '../shared/lifecycle';
import {t} from '../shared/i18n';

/**
 * Preserve DepotDownloader QR modules as crisp SVG rectangles without font gaps
 * or ClearType fringing. Full-block cells are half a module wide and one tall.
 */
export function SteamQrSvg({text}: {text: string}) {
  const rows = text.split('\n').slice(0, 80);
  const width = Math.max(1, ...rows.map(r => Math.min(r.length, 256))) + 16;
  const height = rows.length * 2 + 16;
  const marks: React.ReactNode[] = [];
  rows.forEach((row, y) => {
    const maxCols = Math.min(row.length, 256);
    for (let x = 0; x < maxCols; x++) {
      if (row[x] === '█') {
        const start = x;
        while (x + 1 < maxCols && row[x + 1] === '█') x++;
        marks.push(<rect key={`${y}:${start}`} x={start + 8} y={y * 2 + 8} width={x - start + 1} height={2} />);
      } else if (row[x] === '▀' || row[x] === '▄') {
        marks.push(<rect key={`${y}:${x}`} x={x + 8} y={y * 2 + 8 + (row[x] === '▄' ? 1 : 0)} width={1} height={1} />);
      }
    }
  });
  return (
    <svg
      role="img"
      aria-label="Steam Guard login QR"
      viewBox={`0 0 ${width} ${height}`}
      width={width * 4}
      height={height * 4}
      shapeRendering="crispEdges"
      style={{
        background: '#fff',
        color: '#000',
        whiteSpace: 'pre',
        maxWidth: '100%',
        height: 'auto',
        display: 'block',
        margin: '0 auto',
        borderRadius: '6px',
      }}
    >
      <rect width={width} height={height} fill="#fff" />
      <g fill="#000">{marks}</g>
    </svg>
  );
}

export function SteamQrModal({
  authQr,
  lang,
  onCancel,
}: {
  authQr: string;
  lang: Language;
  onCancel: () => void;
}) {
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    cancelBtnRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      } else if (event.key === 'Tab') {
        // Keep keyboard focus trapped inside modal
        event.preventDefault();
        cancelBtnRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  return (
    <div className="qr-overlay" role="dialog" aria-modal="true" aria-label="Steam QR sign-in">
      <div className="qr-modal">
        <span className="eyebrow">{t(lang, 'qr.eyebrow')}</span>
        <h3>{t(lang, 'qr.title')}</h3>
        <p className="muted">{t(lang, 'qr.body')}</p>
        <div className="qr-svg-wrap">
          <SteamQrSvg text={authQr} />
        </div>
        <div className="actions" style={{justifyContent: 'center'}}>
          <button ref={cancelBtnRef} type="button" className="secondary" onClick={onCancel}>
            {t(lang, 'qr.cancel')}
          </button>
        </div>
      </div>
    </div>
  );
}
