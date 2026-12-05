/**
 * Shared tooltip state
 *
 * All <Tooltip> wrappers feed a single floating element (TooltipLayer.svelte).
 * A tooltip instance per usage is too expensive in the issue tree, where every
 * row carries several of them.
 */

export type TooltipSide = 'top' | 'bottom' | 'left' | 'right';

const SHOW_DELAY_MS = 200;

export const tooltipState = $state({
  anchor: null as HTMLElement | null,
  content: '',
  html: false,
  side: 'top' as TooltipSide
});

let showTimer: ReturnType<typeof setTimeout> | null = null;

function clearShowTimer(): void {
  if (showTimer !== null) {
    clearTimeout(showTimer);
    showTimer = null;
  }
}

export function showTooltip(
  anchor: HTMLElement,
  content: string,
  options: { side?: TooltipSide; html?: boolean; immediate?: boolean } = {}
): void {
  clearShowTimer();
  const show = (): void => {
    showTimer = null;
    if (!anchor.isConnected) return;
    tooltipState.anchor = anchor;
    tooltipState.content = content;
    tooltipState.html = options.html ?? false;
    tooltipState.side = options.side ?? 'top';
  };
  if (options.immediate) {
    show();
  } else {
    showTimer = setTimeout(show, SHOW_DELAY_MS);
  }
}

/**
 * Hide the tooltip. With an anchor, only hides if that anchor owns the tooltip
 * (or is still waiting to show it).
 */
export function hideTooltip(anchor?: HTMLElement): void {
  clearShowTimer();
  if (!anchor || tooltipState.anchor === anchor) {
    tooltipState.anchor = null;
  }
}
