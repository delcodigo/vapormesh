/**
 * Dropdown menus in the menu bar. The markup is `.menuwrap` > a `[data-menu]` title button + a `.dropdown` of
 * `[role=menuitem]` buttons; the items do their own work through their own handlers, this only opens and closes.
 * Click the title to open, click an item, click elsewhere or press Escape to close; Up/Down move between items.
 *
 * A submenu is a `.submenu` inside the dropdown holding a `.subtitle` menuitem (the label) and a `.sub` list of menuitems. It
 * opens on hover, click or Right arrow; Left arrow or Escape closes it and returns to its label.
 */
export function setupMenus(root: HTMLElement): void {
  const wraps = [...root.querySelectorAll<HTMLElement>('.menuwrap')];

  const parts = (wrap: HTMLElement) => {
    const drop = wrap.querySelector<HTMLElement>(':scope > .dropdown')!;
    return {
      title: wrap.querySelector<HTMLButtonElement>('[data-menu]')!,
      drop,
      /** The items of the dropdown itself (not of its submenus), submenu labels included, in order. */
      items: [...drop.querySelectorAll<HTMLButtonElement>(':scope > [role="menuitem"], :scope > .submenu > .subtitle')],
    };
  };
  const setSub = (sub: HTMLElement, open: boolean, focusItem = false) => {
    const label = sub.querySelector<HTMLButtonElement>('.subtitle')!;
    const list = sub.querySelector<HTMLElement>('.sub')!;
    list.hidden = !open;
    label.setAttribute('aria-expanded', String(open));
    if (open && focusItem) list.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  };
  const closeSubs = (wrap: HTMLElement, except?: HTMLElement) => wrap.querySelectorAll<HTMLElement>('.submenu').forEach((s) => s !== except && setSub(s, false));
  const setOpen = (wrap: HTMLElement, open: boolean, focusItem = false) => {
    const { title, drop, items } = parts(wrap);
    drop.hidden = !open;
    title.setAttribute('aria-expanded', String(open));
    title.classList.toggle('open', open);
    if (!open) closeSubs(wrap);
    if (open && focusItem) items[0]?.focus();
  };
  const closeAll = () => wraps.forEach((w) => setOpen(w, false));

  for (const wrap of wraps) {
    const { title, drop, items } = parts(wrap);
    title.addEventListener('click', () => {
      const wasOpen = !drop.hidden;
      closeAll();
      setOpen(wrap, !wasOpen);
    });
    // dropping from the keyboard
    title.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        closeAll();
        setOpen(wrap, true, true);
      }
    });
    drop.addEventListener('click', (e) => {
      const label = (e.target as HTMLElement).closest<HTMLElement>('.subtitle');
      if (label) {
        // a submenu label opens its list and leaves the menu open
        const sub = label.parentElement!;
        const open = !!sub.querySelector<HTMLElement>('.sub')!.hidden;
        closeSubs(wrap, sub);
        setSub(sub, open);
        return;
      }
      setOpen(wrap, false);
    });
    for (const sub of wrap.querySelectorAll<HTMLElement>('.submenu')) {
      sub.addEventListener('pointerenter', () => {
        closeSubs(wrap, sub);
        setSub(sub, true);
      });
      sub.addEventListener('pointerleave', () => {
        if (!sub.contains(document.activeElement)) setSub(sub, false);
      });
    }
    // hovering a plain item closes a submenu opened by hovering
    for (const item of items) if (!item.classList.contains('subtitle')) item.addEventListener('pointerenter', () => closeSubs(wrap));

    drop.addEventListener('keydown', (e) => {
      // keys inside an open menu belong to the menu: the editor's shortcuts (Space clears the selection, M is Move...) must not fire
      e.stopPropagation();
      const target = document.activeElement as HTMLButtonElement;
      const sub = target.closest<HTMLElement>('.submenu');
      const inSub = !!target.closest('.sub');
      const siblings = inSub ? [...sub!.querySelectorAll<HTMLButtonElement>('.sub > [role="menuitem"]')] : items;
      const at = siblings.indexOf(target);
      if (e.key === 'ArrowDown') siblings[(at + 1) % siblings.length]?.focus();
      else if (e.key === 'ArrowUp') siblings[(at - 1 + siblings.length) % siblings.length]?.focus();
      else if (e.key === 'ArrowRight' && target.classList.contains('subtitle')) {
        closeSubs(wrap, target.parentElement!);
        setSub(target.parentElement!, true, true);
      } else if (e.key === 'ArrowLeft' && inSub) {
        setSub(sub!, false);
        sub!.querySelector<HTMLButtonElement>('.subtitle')!.focus();
      } else if (e.key === 'Escape') {
        if (inSub) {
          setSub(sub!, false);
          sub!.querySelector<HTMLButtonElement>('.subtitle')!.focus();
        } else {
          setOpen(wrap, false);
          title.focus();
        }
      } else return;
      e.preventDefault();
    });
  }
  document.addEventListener('pointerdown', (e) => {
    if (!(e.target as HTMLElement).closest('.menuwrap')) closeAll();
  });
  window.addEventListener('blur', closeAll);
  // Escape closes an open menu even when it was opened with the mouse and focus is elsewhere
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && wraps.some((w) => !parts(w).drop.hidden)) closeAll();
  });
}
