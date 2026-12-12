/** Smallest plot width the chart keeps, whatever room the line-end names ask for. */
export const MIN_PLOT_W = 40

/**
 * Next right margin of a line chart whose series names (drawn after the last point) overflow by `overflow` px.
 * Grows by the overflow and never past `width - left - MIN_PLOT_W`, so repeated calls settle: once the cap is
 * reached the margin stops changing even if a very long name still does not fit (no render loop).
 */
export function nextPadRight(padRight: number, overflow: number, width: number, left: number): number {
  const cap = Math.max(padRight, width - left - MIN_PLOT_W)
  if (overflow <= 0.5) return padRight
  return Math.min(cap, padRight + Math.ceil(overflow) + 2)
}
