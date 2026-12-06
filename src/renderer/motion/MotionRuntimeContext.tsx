import React, {createContext, useContext, useEffect, useMemo, useState} from 'react';
import {LazyMotion, MotionConfig, domMax} from 'motion/react';
import type {GameLifecyclePhase} from '../../shared/lifecycle';

export interface MotionRuntimeInput {
  reducedMotionPref: boolean;
  osReducedMotion: boolean;
  lowPerformanceMode: boolean;
  startupAnimationPref: boolean;
  windowPaused: boolean;
  documentHidden: boolean;
  gamePhase?: GameLifecyclePhase | null;
  smokeMode: boolean;
}

export interface MotionRuntimeState {
  reducedMotion: boolean;
  lowPerformance: boolean;
  gameActive: boolean;
  windowPaused: boolean;
  /** True whenever ambient GPU/CSS loops must stop (minimized, tray, game launching/running, reduced motion, or low-perf). */
  ambientPaused: boolean;
  /** True only when WebGL Aurora canvas is allowed to mount (never in Low-Performance or Reduced Motion). */
  webglEnabled: boolean;
  /** True only when subtle fog strata should render. */
  fogEnabled: boolean;
  /** True when short cold-launch crest animation may play. */
  allowStartupIntro: boolean;
  /** MotionConfig reducedMotion policy. */
  motionConfigMode: 'user' | 'always';
}

const GAME_ACTIVE_PHASES: ReadonlySet<GameLifecyclePhase> = new Set([
  'LAUNCHING',
  'RUNNING_MANAGED',
  'RUNNING_EXTERNAL',
]);

export function deriveMotionRuntimeState(input: MotionRuntimeInput): MotionRuntimeState {
  const reducedMotion = Boolean(input.reducedMotionPref || input.osReducedMotion);
  const lowPerformance = Boolean(input.lowPerformanceMode);
  const gameActive = Boolean(input.gamePhase && GAME_ACTIVE_PHASES.has(input.gamePhase));
  const windowPaused = Boolean(input.windowPaused || input.documentHidden);
  const ambientPaused = windowPaused || gameActive || reducedMotion || lowPerformance;
  const webglEnabled = !lowPerformance && !reducedMotion;
  const fogEnabled = !lowPerformance && !reducedMotion;
  const allowStartupIntro =
    Boolean(input.startupAnimationPref) &&
    !reducedMotion &&
    !lowPerformance &&
    !input.smokeMode &&
    !windowPaused &&
    !gameActive;
  const motionConfigMode: 'user' | 'always' =
    reducedMotion || lowPerformance || windowPaused || gameActive ? 'always' : 'user';

  return {
    reducedMotion,
    lowPerformance,
    gameActive,
    windowPaused,
    ambientPaused,
    webglEnabled,
    fogEnabled,
    allowStartupIntro,
    motionConfigMode,
  };
}

const DEFAULT_STATE: MotionRuntimeState = {
  reducedMotion: false,
  lowPerformance: false,
  gameActive: false,
  windowPaused: false,
  ambientPaused: false,
  webglEnabled: true,
  fogEnabled: true,
  allowStartupIntro: false,
  motionConfigMode: 'user',
};

const MotionRuntimeContext = createContext<MotionRuntimeState>(DEFAULT_STATE);

export function useMotionRuntime(): MotionRuntimeState {
  return useContext(MotionRuntimeContext);
}

export function MotionRuntimeProvider({
  reducedMotionPref,
  lowPerformanceMode,
  startupAnimationPref,
  windowPaused,
  gamePhase,
  smokeMode,
  children,
}: {
  reducedMotionPref: boolean;
  lowPerformanceMode: boolean;
  startupAnimationPref: boolean;
  windowPaused: boolean;
  gamePhase?: GameLifecyclePhase | null;
  smokeMode: boolean;
  children: React.ReactNode;
}) {
  const [osReducedMotion, setOsReducedMotion] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });
  const [documentHidden, setDocumentHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false
  );

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setOsReducedMotion(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVis = () => setDocumentHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const state = useMemo(
    () =>
      deriveMotionRuntimeState({
        reducedMotionPref,
        osReducedMotion,
        lowPerformanceMode,
        startupAnimationPref,
        windowPaused,
        documentHidden,
        gamePhase,
        smokeMode,
      }),
    [reducedMotionPref, osReducedMotion, lowPerformanceMode, startupAnimationPref, windowPaused, documentHidden, gamePhase, smokeMode]
  );

  return (
    <MotionRuntimeContext.Provider value={state}>
      <LazyMotion features={domMax}>
        <MotionConfig reducedMotion={state.motionConfigMode}>{children}</MotionConfig>
      </LazyMotion>
    </MotionRuntimeContext.Provider>
  );
}
