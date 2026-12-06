import React, {useId, useState} from 'react';
import {AnimatePresence, m} from 'motion/react';
import {ChevronDown} from 'lucide-react';
import {NORDIC_EASE} from '../motion/tokens';
import {useMotionRuntime} from '../motion/MotionRuntimeContext';

export interface AccordionProps {
  title: string;
  subtitle?: string;
  badge?: string;
  defaultOpen?: boolean;
  testId?: string;
  children: React.ReactNode;
}

export function Accordion({
  title,
  subtitle,
  badge,
  defaultOpen = false,
  testId,
  children,
}: AccordionProps) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();
  const {reducedMotion, lowPerformance} = useMotionRuntime();

  return (
    <section className={`fv-accordion ${open ? 'is-open' : ''}`} data-testid={testId}>
      <button
        type="button"
        className="fv-accordion-trigger"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen(v => !v)}
      >
        <div className="fv-accordion-head-text">
          <span className="fv-accordion-title">{title}</span>
          {subtitle && <span className="fv-accordion-subtitle">{subtitle}</span>}
        </div>
        <div className="fv-accordion-right">
          {badge && <span className="fv-chip">{badge}</span>}
          <ChevronDown
            size={16}
            strokeWidth={1.7}
            className={`fv-accordion-chevron ${open ? 'rotated' : ''}`}
            aria-hidden="true"
          />
        </div>
      </button>

      <AnimatePresence initial={false}>
        {open && (
          <m.div
            id={contentId}
            className="fv-accordion-body-wrap"
            initial={reducedMotion || lowPerformance ? {opacity: 1} : {height: 0, opacity: 0}}
            animate={{height: 'auto', opacity: 1}}
            exit={reducedMotion || lowPerformance ? {opacity: 0} : {height: 0, opacity: 0}}
            transition={{duration: reducedMotion || lowPerformance ? 0.08 : 0.22, ease: NORDIC_EASE}}
          >
            <div className="fv-accordion-body">{children}</div>
          </m.div>
        )}
      </AnimatePresence>
    </section>
  );
}
