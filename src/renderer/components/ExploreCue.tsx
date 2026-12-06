import React from 'react';
import {AnimatePresence, m} from 'motion/react';
import {ChevronDown} from 'lucide-react';
import type {Language} from '../../shared/lifecycle';
import {t} from '../../shared/i18n';
import {NORDIC_EASE} from '../motion/tokens';
import {useMotionRuntime} from '../motion/MotionRuntimeContext';

/**
 * Bottom-center Explore More indicator with staggered animated double chevrons.
 * Smooth-scrolls to the below-the-fold chronicle section and fades out once scrolled.
 */
export function ExploreCue({
  lang,
  visible,
  onExplore,
}: {
  lang: Language;
  visible: boolean;
  onExplore: () => void;
}) {
  const {ambientPaused, reducedMotion, lowPerformance} = useMotionRuntime();
  const animateChevrons = !ambientPaused && !reducedMotion && !lowPerformance;

  return (
    <AnimatePresence>
      {visible && (
        <m.button
          type="button"
          className="fv-explore-cue"
          data-testid="explore-more-cue"
          initial={{opacity: 0, y: 6}}
          animate={{opacity: 1, y: 0}}
          exit={{opacity: 0, y: 6}}
          transition={{duration: 0.22, ease: NORDIC_EASE}}
          onClick={onExplore}
        >
          <span className="fv-explore-label">{t(lang, 'explore.more')}</span>
          <span className="fv-explore-chevrons" aria-hidden="true">
            <m.span
              className="fv-chevron-item"
              animate={animateChevrons ? {y: [0, 3, 0], opacity: [0.45, 0.95, 0.45]} : undefined}
              transition={{duration: 2.0, repeat: Infinity, ease: 'easeInOut'}}
            >
              <ChevronDown size={14} strokeWidth={1.85} />
            </m.span>
            <m.span
              className="fv-chevron-item fv-chevron-second"
              animate={animateChevrons ? {y: [0, 3, 0], opacity: [0.25, 0.85, 0.25]} : undefined}
              transition={{duration: 2.0, repeat: Infinity, delay: 0.28, ease: 'easeInOut'}}
            >
              <ChevronDown size={14} strokeWidth={1.85} />
            </m.span>
          </span>
        </m.button>
      )}
    </AnimatePresence>
  );
}
