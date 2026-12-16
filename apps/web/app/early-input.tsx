'use client';

import { readEarlyInput } from '@taktic/shared';
import { useLayoutEffect } from 'react';

/**
 * Keeps what was typed, chosen or ticked before the scripts arrived
 * (FORM-HYDRATION-003); see readEarlyInput in @taktic/shared.
 *
 * Rendered last in the root layout: layout effects run children first and in
 * order, so every form on the page is hydrated by then, and none has rendered
 * again yet. Mounted once per page load — a client navigation brings no
 * server markup anybody could have typed into.
 */
export function EarlyInput() {
  useLayoutEffect(() => {
    // Read in this commit, entered right after it and before the next paint.
    queueMicrotask(readEarlyInput(document));
  }, []);
  return null;
}
