'use client';

import { useEffect } from 'react';

/**
 * Closes the board's drop-down menus (`details.dc-menu`, the Status and
 * Actions menus) the way menus normally close: a click anywhere outside the
 * open one, or Escape. A bare <details> only closes when its own summary is
 * clicked, so the Status menu used to stay open over the board until someone
 * found the button again.
 *
 * Escape hands focus back to the menu's button, so a keyboard user is not
 * dropped at the top of the page.
 */
export function useMenuDismiss(selector = 'details.dc-menu') {
  useEffect(() => {
    const openMenus = () => Array.from(document.querySelectorAll<HTMLDetailsElement>(`${selector}[open]`));

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      for (const menu of openMenus()) {
        if (!target || !menu.contains(target)) menu.removeAttribute('open');
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const open = openMenus();
      if (!open.length) return;
      for (const menu of open) menu.removeAttribute('open');
      // The last one opened is the one in front; give its button the focus.
      open[open.length - 1].querySelector<HTMLElement>('summary')?.focus();
      e.stopPropagation();
    };

    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [selector]);
}
