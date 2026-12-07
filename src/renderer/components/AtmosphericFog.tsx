import React from 'react';
import {useMotionRuntime} from '../motion/MotionRuntimeContext';

/**
 * Tri-strata low-altitude Nordic mist drifting across the lower landscape above the PlayDock.
 * Pure CSS GPU-composited transforms; completely unmounted in Low-Performance/Reduced Motion
 * and hard-paused via CSS animation-play-state when minimized or Skyrim launches.
 */
export function AtmosphericFog({dimmed = false}: {dimmed?: boolean}) {
  const {fogEnabled, ambientPaused} = useMotionRuntime();
  if (!fogEnabled) return null;

  return (
    <div
      className={`fv-fog-stage ${dimmed ? 'is-dimmed' : ''} ${ambientPaused ? 'is-paused' : ''}`}
      data-testid="atmospheric-fog"
      aria-hidden="true"
    >
      <div className="fv-fog-stratum fv-fog-far" />
      <div className="fv-fog-stratum fv-fog-mid" />
      <div className="fv-fog-stratum fv-fog-near" />
    </div>
  );
}
