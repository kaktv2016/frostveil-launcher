import React, {useEffect, useRef, useState} from 'react';
import {Color, Mesh, Program, Renderer, Triangle} from 'ogl';
import {useMotionRuntime} from '../motion/MotionRuntimeContext';

const VERTEX_SHADER = `#version 300 es
in vec2 position;
void main() {
  gl_Position = vec4(position, 0.0, 1.0);
}
`;

// Restrained Nordic Borealis curtain shader — deep fjord teal to pale glacial cyan
const FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform float uTime;
uniform vec2 uResolution;
uniform vec3 uColorStops[3];

out vec4 fragColor;

vec3 permute(vec3 x) {
  return mod(((x * 34.0) + 1.0) * x, 289.0);
}

float snoise(vec2 v) {
  const vec4 C = vec4(
    0.211324865405187, 0.366025403784439,
    -0.577350269189626, 0.024390243902439
  );
  vec2 i = floor(v + dot(v, C.yy));
  vec2 x0 = v - i + dot(i, C.xx);
  vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec4 x12 = x0.xyxy + C.xxzz;
  x12.xy -= i1;
  i = mod(i, 289.0);
  vec3 p = permute(permute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
  vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
  m = m * m;
  m = m * m;
  vec3 x = 2.0 * fract(p * C.www) - 1.0;
  vec3 h = abs(x) - 0.5;
  vec3 ox = floor(x + 0.5);
  vec3 a0 = x - ox;
  m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
  vec3 g;
  g.x = a0.x * x0.x + h.x * x0.y;
  g.yz = a0.yz * x12.xz + h.yz * x12.yw;
  return 130.0 * dot(m, g);
}

void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  float t = uTime * 0.075;

  // Dual slow-moving curtains focused on the upper sky horizon
  float waveA = snoise(vec2(uv.x * 2.1 + t * 0.8, t * 0.45)) * 0.5 + 0.5;
  float waveB = snoise(vec2(uv.x * 3.4 - t * 0.6, uv.y * 1.1 + t * 0.3)) * 0.5 + 0.5;
  float ribbon = mix(waveA, waveB, 0.45);

  float height = exp(ribbon * 1.2 - 0.52);
  float verticalMask = smoothstep(0.28, 0.88, uv.y) * smoothstep(1.02, 0.78, uv.y);
  float curtain = smoothstep(0.14, 0.64, (uv.y * 1.48 - height * 0.40)) * verticalMask;

  // Nordic Borealis color ramp: deep fjord -> glacial teal -> pale ice cyan
  vec3 ramp1 = mix(uColorStops[0], uColorStops[1], clamp(uv.x * 1.05 + ribbon * 0.3, 0.0, 1.0));
  vec3 ramp2 = mix(ramp1, uColorStops[2], clamp(waveB * 0.72, 0.0, 1.0));

  float alpha = clamp(curtain * 0.58, 0.0, 0.56);
  fragColor = vec4(ramp2 * alpha, alpha);
}
`;

declare global {
  interface Window {
    __FROSTVEIL_AURORA_TICKS?: number;
  }
}

export function AuroraCanvas({dimmed = false}: {dimmed?: boolean}) {
  const {webglEnabled, ambientPaused} = useMotionRuntime();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pausedRef = useRef<boolean>(ambientPaused);
  const [fallbackMode, setFallbackMode] = useState(false);

  pausedRef.current = ambientPaused;

  useEffect(() => {
    if (!webglEnabled) {
      setFallbackMode(true);
      return;
    }
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let rafId = 0;
    let renderer: Renderer | null = null;
    let glCanvas: HTMLCanvasElement | null = null;
    let activeOnLost: ((event: Event) => void) | null = null;
    let activeOnRestored: (() => void) | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let elapsedSec = 0;
    let lastFrameTs = 0;
    const MIN_FRAME_MS = 33.3; // 30 fps cap to keep desktop GPU impact low

    const cleanupGl = (loseContext = true) => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      resizeObserver?.disconnect();
      resizeObserver = null;
      const oldCanvas = glCanvas;
      const oldRenderer = renderer;
      glCanvas = null;
      renderer = null;
      if (oldCanvas) {
        if (activeOnLost) oldCanvas.removeEventListener('webglcontextlost', activeOnLost, false);
        if (activeOnRestored) oldCanvas.removeEventListener('webglcontextrestored', activeOnRestored, false);
        activeOnLost = null;
        activeOnRestored = null;
        if (oldCanvas.parentElement === container) {
          container.removeChild(oldCanvas);
        }
      }
      if (loseContext && oldRenderer) {
        try {
          oldRenderer.gl.getExtension('WEBGL_lose_context')?.loseContext();
        } catch {
          /* ignore */
        }
      }
    };

    const boot = () => {
      if (disposed) return;
      try {
        renderer = new Renderer({
          alpha: true,
          premultipliedAlpha: true,
          antialias: false,
          depth: false,
          stencil: false,
          powerPreference: 'low-power',
          dpr: Math.min(window.devicePixelRatio || 1, 1) * 0.65,
        });
        const gl = renderer.gl;
        if (!gl || !(gl instanceof WebGL2RenderingContext)) {
          cleanupGl();
          setFallbackMode(true);
          return;
        }
        gl.clearColor(0, 0, 0, 0);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        const canvas = gl.canvas;
        glCanvas = canvas;
        canvas.className = 'fv-aurora-canvas';
        canvas.setAttribute('aria-hidden', 'true');
        canvas.dataset.testid = 'aurora-webgl-canvas';
        container.appendChild(canvas);

        const c0 = new Color('#0c2f4a');
        const c1 = new Color('#2676a6');
        const c2 = new Color('#8bd4f6');

        const geometry = new Triangle(gl);
        const program = new Program(gl, {
          vertex: VERTEX_SHADER,
          fragment: FRAGMENT_SHADER,
          uniforms: {
            uTime: {value: 0},
            uResolution: {value: [container.clientWidth || 1280, container.clientHeight || 760]},
            uColorStops: {
              value: [
                [c0.r, c0.g, c0.b],
                [c1.r, c1.g, c1.b],
                [c2.r, c2.g, c2.b],
              ],
            },
          },
        });
        const mesh = new Mesh(gl, {geometry, program});

        const resize = () => {
          if (!renderer || !container) return;
          const w = Math.max(1, container.clientWidth);
          const h = Math.max(1, container.clientHeight);
          renderer.setSize(w, h);
          program.uniforms.uResolution.value = [gl.drawingBufferWidth, gl.drawingBufferHeight];
        };
        resize();
        resizeObserver = new ResizeObserver(resize);
        resizeObserver.observe(container);

        const onLost = (event: Event) => {
          if (disposed || canvas !== glCanvas) return;
          event.preventDefault();
          if (rafId) {
            cancelAnimationFrame(rafId);
            rafId = 0;
          }
          setFallbackMode(true);
        };
        const onRestored = () => {
          if (disposed || canvas !== glCanvas) return;
          cleanupGl(false);
          setFallbackMode(false);
          boot();
        };
        activeOnLost = onLost;
        activeOnRestored = onRestored;
        canvas.addEventListener('webglcontextlost', onLost, false);
        canvas.addEventListener('webglcontextrestored', onRestored, false);

        setFallbackMode(false);
        // Render one initial static frame so aurora is visible immediately
        renderer.render({scene: mesh});

        const tick = (now: number) => {
          if (disposed || !renderer) return;
          if (pausedRef.current) {
            rafId = 0;
            lastFrameTs = 0;
            return;
          }
          rafId = requestAnimationFrame(tick);
          if (lastFrameTs && now - lastFrameTs < MIN_FRAME_MS) return;
          const dt = lastFrameTs ? Math.min(0.1, (now - lastFrameTs) / 1000) : 0.033;
          lastFrameTs = now;
          elapsedSec += dt;
          program.uniforms.uTime.value = elapsedSec;
          renderer.render({scene: mesh});
          window.__FROSTVEIL_AURORA_TICKS = (window.__FROSTVEIL_AURORA_TICKS ?? 0) + 1;
        };

        if (!pausedRef.current) {
          rafId = requestAnimationFrame(tick);
        }

        // Expose resume trigger on container element so pause-effect can restart cleanly without re-creating GL context
        (container as unknown as {_resumeAurora?: () => void; _pauseAurora?: () => void})._resumeAurora = () => {
          if (!disposed && renderer && !rafId && !pausedRef.current) {
            lastFrameTs = 0;
            rafId = requestAnimationFrame(tick);
          }
        };
        (container as unknown as {_pauseAurora?: () => void})._pauseAurora = () => {
          if (rafId) {
            cancelAnimationFrame(rafId);
            rafId = 0;
          }
          lastFrameTs = 0;
        };
      } catch {
        cleanupGl();
        setFallbackMode(true);
      }
    };

    boot();

    return () => {
      disposed = true;
      delete (container as unknown as {_resumeAurora?: () => void})._resumeAurora;
      delete (container as unknown as {_pauseAurora?: () => void})._pauseAurora;
      cleanupGl();
    };
  }, [webglEnabled]);

  // Hard pause / resume rAF loop without destroying WebGL resources
  useEffect(() => {
    const container = containerRef.current as unknown as {_resumeAurora?: () => void; _pauseAurora?: () => void} | null;
    if (!container) return;
    if (ambientPaused) {
      container._pauseAurora?.();
    } else {
      container._resumeAurora?.();
    }
  }, [ambientPaused]);

  if (!webglEnabled) {
    return null;
  }

  return (
    <div
      ref={containerRef}
      className={`fv-aurora-layer ${dimmed ? 'is-dimmed' : ''} ${fallbackMode ? 'is-fallback' : ''}`}
      data-testid="aurora-layer"
      data-webgl-fallback={fallbackMode ? 'true' : 'false'}
      aria-hidden="true"
    >
      {fallbackMode && <div className="fv-aurora-css-fallback" />}
    </div>
  );
}
