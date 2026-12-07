import {useEffect, useRef} from 'react';
import type {Language} from '../../shared/lifecycle';
import {t} from '../../shared/i18n';
import {useMotionRuntime} from '../motion/MotionRuntimeContext';

/**
 * Coordinates seamless dismissal of the single pre-React `#fv-boot-splash` screen
 * rendered directly from `index.html` + `boot-splash.css` before React initializes.
 *
 * Guarantees:
 * - Zero duplicate startup animations (single continuous splash from first paint to Dashboard).
 * - Never adds artificial full delays after the app is already ready (measures from navigation t=0).
 * - In `static` mode (startupAnimation=false, Reduced Motion, or Low-Performance), dismisses
 *   immediately once initial Dashboard state is ready (0 ms decorative hold).
 * - Instantly skippable via click or any non-modifier key in animated mode.
 * - Fail-safe timeout guarantees the user can never be trapped on the splash screen even on IPC error.
 */
const MIN_ANIMATED_REVEAL_MS = 950;
const FAILSAFE_DISMISS_MS = 4000;
const FADE_OUT_ANIMATED_MS = 350;
const FADE_OUT_STATIC_MS = 150;

export function StartupIntro({
  lang,
  readyToDecide,
}: {
  lang: Language;
  readyToDecide: boolean;
}) {
  const {allowStartupIntro, reducedMotion, lowPerformance} = useMotionRuntime();
  const dismissedRef = useRef(false);

  const dismissSplash = (instant = false) => {
    if (dismissedRef.current) return;
    dismissedRef.current = true;
    const el = document.getElementById('fv-boot-splash');
    if (!el) return;
    const bootMode = document.documentElement.getAttribute('data-fv-boot');
    if (instant || bootMode === 'skip') {
      el.remove();
      return;
    }
    el.classList.add('is-exiting');
    const fadeMs = bootMode === 'static' || reducedMotion || lowPerformance ? FADE_OUT_STATIC_MS : FADE_OUT_ANIMATED_MS;
    window.setTimeout(() => {
      document.getElementById('fv-boot-splash')?.remove();
    }, fadeMs);
  };

  // Immediately bind skip listeners & hard fail-safe timeout on mount
  useEffect(() => {
    const el = document.getElementById('fv-boot-splash');
    if (!el) {
      dismissedRef.current = true;
      return;
    }
    const bootMode = document.documentElement.getAttribute('data-fv-boot');
    if (bootMode === 'skip') {
      dismissSplash(true);
      return;
    }

    const onClick = () => {
      if (bootMode !== 'static') dismissSplash(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (bootMode === 'static') return;
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
      dismissSplash(false);
    };

    el.addEventListener('click', onClick);
    window.addEventListener('keydown', onKeyDown);
    const failsafeTimer = window.setTimeout(() => dismissSplash(false), FAILSAFE_DISMISS_MS);

    return () => {
      el.removeEventListener('click', onClick);
      window.removeEventListener('keydown', onKeyDown);
      window.clearTimeout(failsafeTimer);
    };
  }, []);

  // Localize skip hint once language is resolved (animated mode only)
  useEffect(() => {
    const hint = document.getElementById('fv-boot-hint');
    if (!hint) return;
    const bootMode = document.documentElement.getAttribute('data-fv-boot');
    hint.textContent = bootMode === 'animated' && !reducedMotion && !lowPerformance ? t(lang, 'intro.skipHint') : '';
  }, [lang, reducedMotion, lowPerformance]);

  // Dismiss seamlessly as soon as Dashboard is hydrated (respecting brief reveal from navigation t=0)
  useEffect(() => {
    if (!readyToDecide || dismissedRef.current) return;
    const el = document.getElementById('fv-boot-splash');
    if (!el) {
      dismissedRef.current = true;
      return;
    }
    const bootMode = document.documentElement.getAttribute('data-fv-boot');
    if (bootMode === 'skip') {
      dismissSplash(true);
      return;
    }
    if (bootMode === 'static' || reducedMotion || lowPerformance) {
      dismissSplash(false);
      return;
    }
    if (bootMode !== 'animated' && !allowStartupIntro) {
      dismissSplash(false);
      return;
    }
    const elapsedMs = typeof performance !== 'undefined' ? performance.now() : MIN_ANIMATED_REVEAL_MS;
    const remainingMs = Math.max(0, Math.round(MIN_ANIMATED_REVEAL_MS - elapsedMs));
    if (remainingMs <= 0) {
      dismissSplash(false);
      return;
    }
    const timer = window.setTimeout(() => dismissSplash(false), remainingMs);
    return () => window.clearTimeout(timer);
  }, [readyToDecide, allowStartupIntro, reducedMotion, lowPerformance]);

  return null;
}
