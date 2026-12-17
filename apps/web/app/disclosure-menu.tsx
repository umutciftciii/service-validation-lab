'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useRef, type ReactNode } from 'react';

type DisclosureMenuProps = {
  className: string;
  testId?: string;
  /** The `<summary>` and the panel under it, rendered on the server. */
  children: ReactNode;
};

/**
 * A `<details>` that behaves like the small header menus it is used for.
 *
 * The element opens and closes by pointer, Enter and Space on its own, before
 * and without any JavaScript. What it does not do alone is close: an open menu
 * stayed over the page until somebody found its button again. This adds the
 * rest of the contract a disclosure is expected to keep — Escape closes it and
 * returns focus to its button, a press outside closes it, and arriving at
 * another page closes it (T-05).
 *
 * Its content is plain links and buttons, not `role="menu"`: that role promises
 * arrow-key navigation these lists do not have, and a screen reader told to
 * expect it stops offering the links as links.
 */
export function DisclosureMenu({ className, testId, children }: DisclosureMenuProps) {
  const ref = useRef<HTMLDetailsElement | null>(null);
  const pathname = usePathname();

  useEffect(() => {
    if (ref.current) ref.current.open = false;
  }, [pathname]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const details = ref.current;
      if (event.key !== 'Escape' || !details?.open) return;
      const hadFocus = details.contains(document.activeElement);
      details.open = false;
      if (hadFocus) details.querySelector('summary')?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const details = ref.current;
      if (details?.open && !details.contains(event.target as Node)) details.open = false;
    };

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, []);

  return (
    <details ref={ref} className={className} data-testid={testId}>
      {children}
    </details>
  );
}
