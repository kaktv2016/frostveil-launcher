import type {Transition, Variants} from 'motion/react';

export const NORDIC_EASE = [0.22, 1, 0.36, 1] as const;

export const NAV_INDICATOR_SPRING: Transition = {
  type: 'spring',
  stiffness: 420,
  damping: 34,
  mass: 0.8,
};

export const PRESS_SPRING: Transition = {
  type: 'spring',
  stiffness: 520,
  damping: 32,
};

export const PAGE_TRANSITION: Transition = {
  duration: 0.2,
  ease: NORDIC_EASE,
};

export const PAGE_VARIANTS: Variants = {
  initial: {opacity: 0, y: 8},
  animate: {opacity: 1, y: 0},
  exit: {opacity: 0, y: -6},
};

export const PAGE_VARIANTS_REDUCED: Variants = {
  initial: {opacity: 0},
  animate: {opacity: 1},
  exit: {opacity: 0},
};
