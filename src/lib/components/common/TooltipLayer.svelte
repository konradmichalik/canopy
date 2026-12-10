<script lang="ts">
  import { tooltipState, hideTooltip, type TooltipSide } from './tooltip-state.svelte';

  const OFFSET = 6; // Gap between anchor and tooltip
  const VIEWPORT_PADDING = 8;

  let tip: HTMLDivElement | null = $state(null);
  let position = $state<{ x: number; y: number } | null>(null);

  function place(
    anchorRect: DOMRect,
    tipRect: DOMRect,
    side: TooltipSide
  ): { x: number; y: number } {
    const centerX = anchorRect.left + anchorRect.width / 2 - tipRect.width / 2;
    const centerY = anchorRect.top + anchorRect.height / 2 - tipRect.height / 2;

    switch (side) {
      case 'bottom':
        return { x: centerX, y: anchorRect.bottom + OFFSET };
      case 'left':
        return { x: anchorRect.left - tipRect.width - OFFSET, y: centerY };
      case 'right':
        return { x: anchorRect.right + OFFSET, y: centerY };
      default:
        return { x: centerX, y: anchorRect.top - tipRect.height - OFFSET };
    }
  }

  function fits(pos: { x: number; y: number }, tipRect: DOMRect): boolean {
    return (
      pos.x >= VIEWPORT_PADDING &&
      pos.y >= VIEWPORT_PADDING &&
      pos.x + tipRect.width <= window.innerWidth - VIEWPORT_PADDING &&
      pos.y + tipRect.height <= window.innerHeight - VIEWPORT_PADDING
    );
  }

  const OPPOSITE: Record<TooltipSide, TooltipSide> = {
    top: 'bottom',
    bottom: 'top',
    left: 'right',
    right: 'left'
  };

  // Position the tooltip once it is rendered (its size is needed for that)
  $effect(() => {
    const anchor = tooltipState.anchor;
    const side = tooltipState.side;
    // Re-run when the content changes, since it changes the size
    void tooltipState.content;

    if (!anchor || !tip) {
      position = null;
      return;
    }

    const anchorRect = anchor.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();

    // Preferred side, flipped if it does not fit, then clamped into the viewport
    let pos = place(anchorRect, tipRect, side);
    if (!fits(pos, tipRect)) {
      const flipped = place(anchorRect, tipRect, OPPOSITE[side]);
      if (fits(flipped, tipRect)) pos = flipped;
    }

    position = {
      x: Math.max(
        VIEWPORT_PADDING,
        Math.min(pos.x, window.innerWidth - tipRect.width - VIEWPORT_PADDING)
      ),
      y: Math.max(
        VIEWPORT_PADDING,
        Math.min(pos.y, window.innerHeight - tipRect.height - VIEWPORT_PADDING)
      )
    };
  });

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape') hideTooltip();
  }
</script>

<!-- The anchor moves away on scroll/resize, so the tooltip would point at nothing -->
<svelte:window
  onscrollcapture={() => hideTooltip()}
  onresize={() => hideTooltip()}
  onkeydown={handleKeydown}
/>

{#if tooltipState.anchor && tooltipState.content}
  <div
    bind:this={tip}
    role="tooltip"
    class="fixed z-[100] pointer-events-none w-max bg-popover text-popover-foreground border shadow-md text-xs font-medium px-3 py-1.5 rounded-md max-w-[300px] whitespace-pre-line motion-safe:animate-in motion-safe:fade-in-0"
    style:left="{Math.round(position?.x ?? 0)}px"
    style:top="{Math.round(position?.y ?? 0)}px"
    style:visibility={position ? 'visible' : 'hidden'}
  >
    {#if tooltipState.html}
      <!-- eslint-disable-next-line svelte/no-at-html-tags -- HTML mode is opt-in and content is developer-controlled -->
      {@html tooltipState.content}
    {:else}
      {tooltipState.content}
    {/if}
  </div>
{/if}
