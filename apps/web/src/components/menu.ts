// The small-screen menu: only its button opens it; everything else closes it.
export type MenuEvent =
  "toggle" | "link" | "escape" | "outside" | "route" | "wide";

export const menuReducer = (open: boolean, event: MenuEvent) =>
  event === "toggle" && !open;

// A press or focus move leaves the header. No target (Safari does not focus a
// clicked link) is not leaving.
export const isOutside = <T>(
  box: { contains: (node: T) => boolean },
  target: T | null,
) => target !== null && !box.contains(target);
