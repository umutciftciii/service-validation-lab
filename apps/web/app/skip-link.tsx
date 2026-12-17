'use client';

import type { MouseEvent } from 'react';

/** Every `main` element in the application carries this id (test/page-structure.spec.ts). */
export const CONTENT_ID = 'icerik';

/**
 * "Ana içeriğe geç": the first thing Tab reaches on every page, so a keyboard
 * user does not walk the header or the panel menu each time (U-12).
 *
 * The link works without JavaScript — it is a fragment. With it, focus itself
 * moves into the content: a browser that only scrolls to a fragment leaves the
 * next Tab back in the menu. The target is focusable for the jump alone;
 * a permanent `tabindex` would make every click on the page's background move
 * focus to it.
 */
export function SkipLink() {
  function skip(event: MouseEvent<HTMLAnchorElement>) {
    const target = document.getElementById(CONTENT_ID);
    if (!target) return;

    event.preventDefault();
    target.setAttribute('tabindex', '-1');
    target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true });
    target.focus();
    target.scrollIntoView({ block: 'start' });
  }

  return (
    <a className="skip-link" href={`#${CONTENT_ID}`} onClick={skip}>
      Ana içeriğe geç
    </a>
  );
}
