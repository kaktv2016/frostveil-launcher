import React from 'react';
import type {LauncherBackground} from '../backgrounds';
import {useMotionRuntime} from '../motion/MotionRuntimeContext';
import {AuroraCanvas} from './AuroraCanvas';
import {AtmosphericFog} from './AtmosphericFog';

export function AmbientStage({
  bg,
  dimmed,
}: {
  bg: LauncherBackground;
  dimmed: boolean;
}) {
  const {ambientPaused, lowPerformance, reducedMotion} = useMotionRuntime();

  return (
    <div
      className={`fv-ambient-stage ${ambientPaused ? 'is-paused' : ''} ${lowPerformance ? 'is-low-perf' : ''}`}
      data-testid="ambient-stage"
      data-motion-paused={ambientPaused ? 'true' : 'false'}
      aria-hidden="true"
    >
      {/* Layer 0: Skyrim Wallpaper */}
      <img
        key={bg.id}
        src={bg.src}
        alt=""
        className={`fv-bg-image ${dimmed ? 'is-dimmed' : ''} ${reducedMotion || lowPerformance ? 'no-drift' : ''}`}
        style={{objectPosition: bg.position}}
      />
      {/* Layer 1: Wallpaper darkening vignette (BEFORE atmospheric effects so Aurora & Fog remain luminous) */}
      <div className={`fv-bg-vignette ${dimmed ? 'is-dimmed' : ''}`} />
      {/* Layer 2: Flowing Nordic Borealis Aurora ribbons (OGL WebGL2 + CSS fallback) */}
      <AuroraCanvas dimmed={dimmed} />
      {/* Layer 3: Multi-strata drifting lower-valley atmospheric mist */}
      <AtmosphericFog dimmed={dimmed} />
      {/* Layer 4: Restrained edge-only readability scrim behind TopBar & fixed PlayDock */}
      <div className={`fv-ui-readability-scrim ${dimmed ? 'is-dimmed' : ''}`} />
    </div>
  );
}
