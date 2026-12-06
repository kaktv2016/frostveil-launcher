import React, {useRef} from 'react';
import {useMotionRuntime} from '../motion/MotionRuntimeContext';

export interface MetallicSurfaceProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode;
  className?: string;
  interactiveSheen?: boolean;
}

/**
 * Cold forged-metal container with restrained cursor-tracked frost sheen
 * (adapted from React Bits SpotlightCard concept; updates CSS custom properties
 * via CSSOM setProperty — 100% compliant with strict `style-src 'self'` CSP).
 */
export function MetallicSurface({
  children,
  className = '',
  interactiveSheen = true,
  onMouseMove,
  ...rest
}: MetallicSurfaceProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const {ambientPaused, lowPerformance, reducedMotion} = useMotionRuntime();
  const sheenActive = interactiveSheen && !ambientPaused && !lowPerformance && !reducedMotion;

  const handleMove: React.MouseEventHandler<HTMLDivElement> = event => {
    if (sheenActive && ref.current) {
      const rect = ref.current.getBoundingClientRect();
      ref.current.style.setProperty('--fv-mx', `${Math.round(event.clientX - rect.left)}px`);
      ref.current.style.setProperty('--fv-my', `${Math.round(event.clientY - rect.top)}px`);
    }
    onMouseMove?.(event);
  };

  return (
    <div
      ref={ref}
      className={`fv-metallic-surface ${sheenActive ? 'has-sheen' : ''} ${className}`.trim()}
      onMouseMove={handleMove}
      {...rest}
    >
      {children}
    </div>
  );
}
