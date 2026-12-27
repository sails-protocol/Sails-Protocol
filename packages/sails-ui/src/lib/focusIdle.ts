/** True when moving focus would not take the person away from something they are doing: nothing focused, the page body, or inside one of `regions` (never a text field elsewhere, such as the chat). */
export const focusIsIdle = (active: Element | null, body: Element | null, regions: (Element | null)[]): boolean =>
  !active || active === body || regions.some((r) => !!r && r.contains(active))
