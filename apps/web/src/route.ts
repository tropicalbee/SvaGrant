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

export function useRoute(): Route {
  const route = useSyncExternalStore(subscribe, current);
  const previous = useRef<Route>("home");

  useEffect(() => {
    if (previous.current === route) return;
    previous.current = route;
    document.title = titles[route];
    // The section a landing link names did not exist when the hash changed.
    const section =
      route === "home" ? document.getElementById(location.hash.slice(1)) : null;
    if (section && section.id !== "top") {
      section.scrollIntoView();
      return;
    }
    window.scrollTo(0, 0);
    const heading = document.querySelector<HTMLElement>("main h1");
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }, [route]);

  return route;
}
