import React, {useEffect, useState} from 'react';
import {AnimatePresence, m} from 'motion/react';
import type {Language} from '../../shared/lifecycle';
import {t} from '../../shared/i18n';
import {NORDIC_EASE} from '../motion/tokens';
import {useMotionRuntime} from '../motion/MotionRuntimeContext';
import frostveilCrest from '../assets/frostveil-crest.png';

/**
 * Brief (<= 1,050 ms), optional cold-startup reveal showcasing the official Frostveil
 * dragon crest with a single restrained frost-glint sweep.
 * - Never blocks background IPC scanning.
 * - Instantly skippable via click, Escape, or any key.
 * - Automatically bypassed in Reduced Motion, Low-Performance, minimized launch, or smoke fixtures.
 */
export function StartupIntro({
  lang,
  readyToDecide,
}: {
  lang: Language;
  readyToDecide: boolean;
}) {
  const {allowStartupIntro} = useMotionRuntime();
  const [phase, setPhase] = useState<'pending' | 'playing' | 'done'>('pending');

  useEffect(() => {
    if (phase !== 'pending' || !readyToDecide) return;
    if (!allowStartupIntro) {
      setPhase('done');
      return;
    }
    setPhase('playing');
  }, [phase, readyToDecide, allowStartupIntro]);

  useEffect(() => {
    if (phase !== 'playing') return;
    const timer = window.setTimeout(() => setPhase('done'), 1000);
    const onKey = (e: KeyboardEvent) => {
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
      setPhase('done');
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKey);
    };
  }, [phase]);

  return (
    <AnimatePresence>
      {phase === 'playing' && (
        <m.div
          className="fv-startup-intro"
          data-testid="startup-intro"
          role="presentation"
          initial={{opacity: 1}}
          animate={{opacity: 1}}
          exit={{opacity: 0, transition: {duration: 0.32, ease: NORDIC_EASE}}}
          onClick={() => setPhase('done')}
        >
          <m.div
            className="fv-startup-emblem"
            initial={{opacity: 0, scale: 0.93}}
            animate={{opacity: 1, scale: 1}}
            transition={{duration: 0.55, ease: NORDIC_EASE}}
          >
            <img src={frostveilCrest} alt="" className="fv-startup-crest" draggable={false} />
            <div className="fv-startup-glint" aria-hidden="true" />
            <span className="fv-startup-wordmark">FROSTVEIL</span>
          </m.div>
          <span className="fv-startup-hint">{t(lang, 'intro.skipHint')}</span>
        </m.div>
      )}
    </AnimatePresence>
  );
}
