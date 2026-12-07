import React, {useEffect, useRef, useState} from 'react';
import {Color, Mesh, Program, Renderer, Triangle} from 'ogl';
import {useMotionRuntime} from '../motion/MotionRuntimeContext';

const VERTEX_SHADER = `#version 300 es
in vec2 position;
void main() {
  gl_Position = vec4(position, 0.0, 1.0);
}
`;

// Restrained yet unmistakable Nordic Borealis curtain shader — flowing cold blue, cyan & subtle northern emerald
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

// Compute one flowing aurora ribbon with realistic vertical ray striations and soft upper fade
float auroraRibbon(vec2 uv, float baseHeight, float freqX, float speed, float thickness, float t) {
  float bend = snoise(vec2(uv.x * freqX + t * speed, t * 0.22)) * 0.13;
  float fold = snoise(vec2(uv.x * (freqX * 2.3) - t * (speed * 0.7), t * 0.31)) * 0.055;
  float ridgeY = baseHeight + bend + fold;
  float dist = uv.y - ridgeY;

  // Sharp luminous lower edge of the curtain fading smoothly upward into the night sky
  float lowerEdge = smoothstep(-0.045, 0.028, dist);
  float upperTail = exp(-max(dist, 0.0) * (1.0 / max(thickness, 0.04)));

  // Vertical magnetic curtain rays shimmering slowly along X
  float raysA = snoise(vec2(uv.x * 11.0 + bend * 4.5 + t * 0.28, uv.y * 1.2 - t * 0.18)) * 0.5 + 0.5;
  float raysB = snoise(vec2(uv.x * 21.0 - t * 0.22, uv.y * 0.85 + t * 0.12)) * 0.5 + 0.5;
  float shimmer = mix(0.55, 1.28, raysA * 0.65 + raysB * 0.35);

  return lowerEdge * upperTail * shimmer;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  float t = uTime * 0.14;

  // Three slow intersecting atmospheric curtains sweeping across the upper-mid Nordic sky
  float ribbon1 = auroraRibbon(uv, 0.56, 1.55, 0.36, 0.19, t);
  float ribbon2 = auroraRibbon(uv, 0.67, 2.10, -0.28, 0.17, t + 4.3);
  float ribbon3 = auroraRibbon(uv, 0.48, 1.25, 0.21, 0.14, t + 9.7) * 0.62;

  // Keep lower valley and extreme top bar clear so UI controls remain crisp
  float skyWindow = smoothstep(0.28, 0.54, uv.y) * smoothstep(1.01, 0.87, uv.y);
  // Subtle horizontal framing so ribbons sweep gracefully across the scene
  float horizMask = smoothstep(-0.04, 0.16, uv.x) * smoothstep(1.04, 0.82, uv.x);

  // Color progression: deep glacial blue -> boreal cyan -> subtle northern emerald-teal along crests
  float crestFactor = clamp(ribbon1 * 0.72 + ribbon2 * 0.58, 0.0, 1.0);
  vec3 col1 = mix(uColorStops[0], uColorStops[1], clamp(uv.x * 0.75 + 0.22 + sin(t * 0.4) * 0.12, 0.0, 1.0));
  vec3 col2 = mix(col1, uColorStops[2], clamp(smoothstep(0.22, 0.88, crestFactor) * 0.78, 0.0, 1.0));
  vec3 finalColor = mix(col2, uColorStops[1] * 1.15, clamp(ribbon3 * 0.5, 0.0, 0.45));

  float intensity = clamp((ribbon1 * 0.66 + ribbon2 * 0.54 + ribbon3 * 0.42) * skyWindow * horizMask, 0.0, 1.0);
  float alpha = clamp(intensity * 0.72, 0.0, 0.68);
  fragColor = vec4(finalColor * alpha, alpha);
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

        const c0 = new Color('#145a8c');
        const c1 = new Color('#36bfe0');
        const c2 = new Color('#58e0b8');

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
