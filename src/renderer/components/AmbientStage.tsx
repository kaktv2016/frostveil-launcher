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
      <img
        key={bg.id}
        src={bg.src}
        alt=""
        className={`fv-bg-image ${dimmed ? 'is-dimmed' : ''} ${reducedMotion || lowPerformance ? 'no-drift' : ''}`}
        style={{objectPosition: bg.position}}
      />
      <AuroraCanvas dimmed={dimmed} />
      <AtmosphericFog dimmed={dimmed} />
      <div className={`fv-bg-vignette ${dimmed ? 'is-dimmed' : ''}`} />
    </div>
  );
}
