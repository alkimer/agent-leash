import type React from 'react';

/**
 * Waiting overlay for slow actions (create, pay, delegate, top-up…).
 *
 * It reuses the exact spinner of the mission-closing animation
 * (`.mission-card__closing-overlay` + `.mission-card__spinner`). The host
 * element gets `busy-host busy-host--busy` so the rest of its children are
 * dimmed and stop taking clicks while the operation is in flight.
 */
export function BusyOverlay({ label, testId }: { label: string; testId?: string }) {
  return (
    <div
      className="mission-card__closing-overlay busy-overlay"
      role="status"
      aria-live="polite"
      aria-label={label}
      data-testid={testId}
      // Swallow clicks so a click on the backdrop cannot close a modal mid-flight.
      onClick={(e: React.MouseEvent) => e.stopPropagation()}
    >
      <div className="mission-card__spinner" aria-hidden="true" />
      <span className="busy-overlay__label">{label}</span>
    </div>
  );
}

/** Class names for an element that may host a BusyOverlay. */
export function busyHostClass(busy: boolean): string {
  return busy ? 'busy-host busy-host--busy' : 'busy-host';
}

/** Tooltip for actions disabled while another operation is in flight. */
export const BUSY_HINT = 'Wait for the current operation to finish.';
