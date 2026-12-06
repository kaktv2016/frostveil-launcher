# Third-Party Licenses & Notices

Frostveil Launcher bundles and uses the following open-source libraries and fonts in its renderer and UI motion layer:

## Motion (`motion`)
- **License:** MIT License
- **Source:** https://motion.dev / https://github.com/motiondivision/motion
- **Usage:** Primary UI layout transitions, page transitions (`AnimatePresence`), shared-element navigation indicator, accordions, startup intro, and micro-interactions.

## OGL (`ogl`)
- **License:** The Unlicense (Public Domain)
- **Source:** https://github.com/oframe/ogl
- **Usage:** Minimal zero-dependency WebGL2 wrapper powering the single Dashboard Borealis Aurora backdrop shader (`AuroraCanvas.tsx`).

## Lucide React (`lucide-react`)
- **License:** ISC License
- **Source:** https://lucide.dev
- **Usage:** Tree-shaken monochrome stroke iconography across launcher navigation, launch dock, installation stepper, diagnostics, and settings.

## Cinzel (`@fontsource/cinzel`)
- **License:** SIL Open Font License (OFL) Version 1.1
- **Author:** Natanael Gama
- **Usage:** Bundled offline local `.woff2` display font for Nordic headings and eyebrows (complies with strict `font-src 'self'` CSP).

## Noto Sans Thai (`@fontsource/noto-sans-thai`)
- **License:** SIL Open Font License (OFL) Version 1.1
- **Author:** Google Fonts / Noto Project
- **Usage:** Bundled offline local `.woff2` primary Thai and Latin UI typography (complies with strict `font-src 'self'` CSP).

## Design & Pattern Inspiration (Adapted Custom Source)
- **React Bits** (MIT + Commons Clause): Conceptual inspiration for WebGL aurora shader structure, cursor-tracked metallic sheen, and multi-step stepper patterns — authored as custom Frostveil components.
- **Tympanus / Codrops** (MIT): Conceptual inspiration for low-altitude layered mist and editorial patch-note pacing — zero third-party demo assets or stock imagery bundled.
- **Magic UI & 21st.dev** (MIT): Conceptual inspiration for restrained CTA edge shimmer, Explore More scroll cue, and unobtrusive scrollbar styling.
