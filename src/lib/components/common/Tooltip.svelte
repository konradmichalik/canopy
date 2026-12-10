<script lang="ts">
  import type { Snippet } from 'svelte';
  import { showTooltip, hideTooltip, type TooltipSide } from './tooltip-state.svelte';

  interface Props {
    text?: string;
    content?: string;
    html?: boolean;
    position?: TooltipSide;
    placement?:
      | 'top'
      | 'bottom'
      | 'left'
      | 'right'
      | 'top-start'
      | 'top-end'
      | 'bottom-start'
      | 'bottom-end';
    children: Snippet;
  }

  let { text, content, html = false, position = 'top', placement, children }: Props = $props();

  // Support both text and content props (content takes precedence)
  const tooltipContent = $derived(content ?? text ?? '');

  // Map position/placement to a side
  function getSide(): TooltipSide {
    if (placement) {
      if (placement.startsWith('top')) return 'top';
      if (placement.startsWith('bottom')) return 'bottom';
      if (placement === 'left') return 'left';
      if (placement === 'right') return 'right';
    }
    return position;
  }

  const side = $derived(getSide());

  let anchor: HTMLSpanElement | null = $state(null);

  function show(immediate = false): void {
    if (anchor && tooltipContent) {
      showTooltip(anchor, tooltipContent, { side, html, immediate });
    }
  }

  function hide(): void {
    if (anchor) hideTooltip(anchor);
  }

  function handlePointerEnter(e: PointerEvent): void {
    // Touch has no hover; a tooltip would only get in the way of the tap
    if (e.pointerType !== 'touch') show();
  }

  function handleFocusIn(e: FocusEvent): void {
    // Only for keyboard focus, not for focus caused by a click
    if (e.target instanceof HTMLElement && e.target.matches(':focus-visible')) show(true);
  }

  // Make sure a tooltip never outlives its anchor
  $effect(() => {
    const el = anchor;
    return () => {
      if (el) hideTooltip(el);
    };
  });
</script>

<!-- The floating element itself is rendered once by TooltipLayer.svelte (see App.svelte) -->
<span
  bind:this={anchor}
  class="inline-flex items-center"
  onpointerenter={handlePointerEnter}
  onpointerleave={hide}
  onpointerdown={hide}
  onfocusin={handleFocusIn}
  onfocusout={hide}
>
  {@render children()}
</span>
