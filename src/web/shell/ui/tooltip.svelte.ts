import type { Attachment } from 'svelte/attachments';
import { TOOLTIP_DELAY_MS, TOOLTIP_LEAVE_MS, TOOLTIP_WARM_MS } from '../constants.js';

type Anchor = HTMLElement | SVGElement;
type Placement = 'top' | 'bottom' | 'right';
type Content = { text: string; detail?: string; placement?: Placement };
/** Text only; interactive help uses PopoverCard instead. */
export type TooltipInput = string | null | undefined | Content;

let active = $state.raw<{ anchor: Anchor; content: Content } | null>(null);
let closing: ReturnType<typeof setTimeout>;
let lastShown = -Infinity;

/** Keep a top-layer element within the viewport as its anchor scrolls or resizes. */
export function pinPanel(panel: HTMLElement, anchor: Anchor, placement: Placement = 'bottom', auto = false) {
  function position() {
    const rect = anchor.getBoundingClientRect();
    const { width, height } = panel.getBoundingClientRect();
    const right = placement === 'right' && rect.right + width + 12 <= innerWidth;
    const below = rect.bottom + height + 12 <= innerHeight;
    const above = rect.top >= height + 12;
    const up = (placement === 'top' && above) || (!below && rect.top > innerHeight - rect.bottom);
    const x = right ? rect.right + 4 : rect.left;
    const y = right ? rect.top : up ? rect.top - height - 4 : rect.bottom + 4;
    panel.style.left = `${Math.max(8, Math.min(x, innerWidth - width - 8))}px`;
    panel.style.top = `${Math.max(8, Math.min(y, innerHeight - height - 8))}px`;
  }
  panel.style.position = 'fixed';
  panel.style.inset = 'auto';
  panel.style.margin = '0';
  panel.style.maxWidth = 'min(var(--panel-width, 340px), 100vw - 16px)';
  if (typeof panel.showPopover === 'function') {
    panel.popover = auto ? 'auto' : 'manual';
    panel.showPopover();
  }
  position();
  const observer = new ResizeObserver(position);
  observer.observe(panel);
  observer.observe(anchor);
  window.addEventListener('resize', position);
  document.addEventListener('scroll', position, true);
  return () => {
    observer.disconnect();
    window.removeEventListener('resize', position);
    document.removeEventListener('scroll', position, true);
    if (panel.popover) panel.hidePopover();
  };
}

function hide() {
  clearTimeout(closing);
  if (active) lastShown = performance.now();
  active = null;
}
function leave() {
  clearTimeout(closing);
  closing = setTimeout(hide, TOOLTIP_LEAVE_MS);
}

/** The one tooltip rendered by the shell, shared by HTML and SVG targets. */
export const help = {
  get active() { return active; },
  hold() { clearTimeout(closing); },
  leave,
  hide,
  escape(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !active) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    hide();
  },
};

/** Show the current description on focus or deliberate pointer hover. */
export function tooltip(input: TooltipInput | (() => TooltipInput)): Attachment<Anchor> {
  return (node) => {
    const controller = new AbortController();
    const { signal } = controller;
    const describe = typeof input === 'string' && !node.hasAttribute('aria-description') && !node.hasAttribute('aria-describedby');
    if (describe) node.setAttribute('aria-description', input);
    let opening: ReturnType<typeof setTimeout>;
    let fallback: string | null = null;
    let focusVersion = 0;
    function show() {
      const next = typeof input === 'function' ? input() : input;
      if (!next || !node.isConnected) return;
      help.hold();
      active = { anchor: node, content: typeof next === 'string' ? { text: next } : next };
    }
    function enter(event: Event) {
      if (event.type === 'focus') focusVersion++;
      clearTimeout(opening);
      fallback ??= node.getAttribute('title');
      if (fallback) node.removeAttribute('title');
      if (event.type === 'focus' || active || performance.now() - lastShown < TOOLTIP_WARM_MS) show();
      else opening = setTimeout(show, TOOLTIP_DELAY_MS);
    }
    function exit(event?: Event) {
      if (event?.type === 'blur') {
        const version = focusVersion;
        queueMicrotask(() => { if (version === focusVersion) exit(); });
        return;
      }
      clearTimeout(opening);
      if (fallback && !node.hasAttribute('title')) node.setAttribute('title', fallback);
      fallback = null;
      if (active?.anchor === node) {
        if (event?.type === 'pointerleave') leave();
        else hide();
      }
    }
    node.addEventListener('pointerenter', enter, { signal });
    node.addEventListener('pointerleave', exit, { signal });
    node.addEventListener('focus', enter, { signal });
    node.addEventListener('blur', exit, { signal });
    node.addEventListener('click', exit, { signal });
    return () => {
      controller.abort();
      if (describe) node.removeAttribute('aria-description');
      clearTimeout(opening);
      queueMicrotask(() => exit());
    };
  };
}

/** Reveal full text only when an ellipsized label actually overflows. */
export function overflowTooltip(text?: () => string): Attachment<HTMLElement> {
  return (node) => tooltip(() => {
    const label = node.querySelector<HTMLElement>('[data-overflow]') ?? node;
    return label.scrollWidth > label.clientWidth ? text?.() ?? label.textContent : null;
  })(node);
}

/** Guard pointer and keyboard activation while keeping the reason discoverable. */
export function disabledReason(reason: () => string | null | undefined): Attachment<HTMLElement> {
  return (node) => {
    const message = reason();
    if (!message) return;
    node.setAttribute('aria-disabled', 'true');
    node.setAttribute('aria-description', message);
    const detach = tooltip(message)(node);
    function block(event: Event) {
      if (event instanceof KeyboardEvent && !['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    node.addEventListener('click', block, true);
    node.addEventListener('keydown', block, true);
    return () => {
      node.removeAttribute('aria-disabled');
      node.removeAttribute('aria-description');
      node.removeEventListener('click', block, true);
      node.removeEventListener('keydown', block, true);
      detach?.();
    };
  };
}
