import React, {forwardRef, useEffect, useRef, useState} from 'react';

export interface ScrollAreaProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode;
  className?: string;
}

/**
 * Unobtrusive accessible scroll container:
 * - Hides default intrusive Windows scrollbars when idle.
 * - Reveals an ultra-thin glacial-steel scrollbar thumb softly on scroll or hover.
 * - Preserves full mouse-wheel, trackpad, keyboard (PageUp/PageDown/Home/End/Arrow),
 *   and focus-into-view accessibility.
 */
export const ScrollArea = forwardRef<HTMLDivElement, ScrollAreaProps>(function ScrollArea(
  {children, className = '', onScroll, ...rest},
  forwardedRef
) {
  const [scrolling, setScrolling] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleScroll: React.UIEventHandler<HTMLDivElement> = event => {
    setScrolling(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setScrolling(false), 900);
    onScroll?.(event);
  };

  return (
    <div
      ref={forwardedRef}
      tabIndex={0}
      className={`fv-scroll-area ${scrolling ? 'is-scrolling' : ''} ${className}`.trim()}
      onScroll={handleScroll}
      {...rest}
    >
      {children}
    </div>
  );
});
