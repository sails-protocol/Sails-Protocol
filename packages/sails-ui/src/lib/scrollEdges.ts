/** Which sides of a sideways-scrolling strip still hide something. 4 px of slack: rounding is not hidden content. */
export function hiddenSides(s: { left: number; width: number; content: number }): { left: boolean; right: boolean } {
  return { left: s.left > 4, right: s.left + s.width < s.content - 4 }
}

/** Width of the fade in px: what is under it is hard to read. It does not grow with the text, or it would cover the current option. */
export const EDGE_PX = 48

/** The scroll position that shows the whole item outside the fades, or the same one when it already shows. */
export function scrollToShow(s: { left: number; width: number; content: number }, item: { start: number; width: number }, edge: number): number {
  const max = Math.max(0, s.content - s.width)
  const from = item.start - edge
  const to = item.start + item.width + edge - s.width
  // The start wins when the item does not fit between the fades.
  const next = s.left > from ? from : s.left < to ? Math.min(to, from) : s.left
  return Math.min(max, Math.max(0, next))
}
