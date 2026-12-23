'use client';

import { MotionConfig } from 'motion/react';
import type { ReactNode } from 'react';

/** All motion respects prefers-reduced-motion (#1268). */
export default function MotionProvider({ children }: { children: ReactNode }) {
  return <MotionConfig reducedMotion="user">{children}</MotionConfig>;
}
