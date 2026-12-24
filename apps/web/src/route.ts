import { useEffect, useRef, useSyncExternalStore } from "react";

export type Route = "home" | "wallet" | "developer";

const titles: Record<Route, string> = {
  home: "SvaGrant",
  wallet: "Meera's wallet - SvaGrant",
  developer: "Workflow trace - SvaGrant",
};

// Anything that is not a screen is the landing page, so its #section links
// keep working.
const current = (): Route =>
  location.hash === "#/wallet"
    ? "wallet"
    : location.hash === "#/developer"
      ? "developer"
      : "home";

function subscribe(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

// A lazy screen arrives after the route has changed: use the element now if it
// is there, or as soon as it is. Returns a function that gives up.
export function whenPresent<T>(
  find: () => T | null,
  watch: (changed: () => void) => () => void,
  use: (found: T) => void,
): () => void {
  const now = find();
  if (now) {
    use(now);
    return () => {};
  }
  const stop = watch(() => {
    const found = find();
    if (!found) return;
    stop();
    use(found);
  });
  return stop;
}

function watchMain(changed: () => void) {
  const observer = new MutationObserver(changed);
  observer.observe(document.querySelector("main")!, {
    childList: true,
    subtree: true,
  });
  return () => observer.disconnect();
}

export function useRoute(): Route {
  const route = useSyncExternalStore(subscribe, current);
  const previous = useRef<Route>("home");
  // Not an effect cleanup: StrictMode would cancel the focus on a first load.
  const giveUp = useRef(() => {});

  useEffect(() => {
    if (previous.current === route) return;
    previous.current = route;
    giveUp.current();
    document.title = titles[route];
    // The section a landing link names did not exist when the hash changed.
    const section =
      route === "home" ? document.getElementById(location.hash.slice(1)) : null;
    if (section && section.id !== "top") {
      section.scrollIntoView();
      return;
    }
    window.scrollTo(0, 0);
    giveUp.current = whenPresent(
      () => document.querySelector<HTMLElement>("main h1"),
      watchMain,
      (heading) => {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      },
    );
  }, [route]);

  return route;
}
