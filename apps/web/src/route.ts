import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";

export type Route =
  | { page: "home" | "start" | "join" | "missing" }
  | {
      page: "visits";
      id?: string;
      part?:
        | "agent"
        | "so-far"
        | "add"
        | "ticket"
        | "stop"
        | "take-back"
        | "stop-link"
        | "cancel"
        | "change";
    }
  | { page: "wallet"; part?: "who" | "log" | "stop" | "switch" }
  | { page: "desk"; part?: "visits" | "pass" | "practice"; id?: string }
  | { page: "stopped"; id?: "too-much" | "taken-back" | "twice" | "run-out" }
  | { page: "developer"; id?: string };

const id = "[A-Za-z0-9_-]{1,64}";
// The addresses of docs/app-contract.md, "Pages".
const table: [RegExp, Route["page"], ...("id" | "part")[]][] = [
  [/^#\/start$/, "start"],
  [
    new RegExp(
      `^#/visits(?:/(${id})(?:/(agent|so-far|add|ticket|stop|take-back|stop-link|cancel|change))?)?$`,
    ),
    "visits",
    "id",
    "part",
  ],
  [/^#\/desk\/(pass|practice)$/, "desk", "part"],
  [/^#\/stopped(?:\/(too-much|taken-back|twice|run-out))?$/, "stopped", "id"],
  [/^#\/join$/, "join"],
  [/^#\/wallet(?:\/(who|log|stop|switch))?$/, "wallet", "part"],
  [new RegExp(`^#/desk(?:/(visits)(?:/(${id}))?)?$`), "desk", "part", "id"],
  [new RegExp(`^#/developer(?:/(${id}))?$`), "developer", "id"],
];

// Anything that is not under #/ is the landing page, so its #section links
// keep working.
export function parse(hash: string): Route {
  if (!hash.startsWith("#/")) return { page: "home" };
  for (const [pattern, page, ...names] of table) {
    const match = pattern.exec(hash);
    if (!match) continue;
    const route: Record<string, string> = { page };
    names.forEach((name, i) => {
      if (match[i + 1]) route[name] = match[i + 1];
    });
    return route as Route;
  }
  return { page: "missing" };
}

type Tab = {
  location: { hash: string; pathname: string; search: string };
  history: { replaceState: (data: null, unused: string, url: string) => void };
  addEventListener: (type: "hashchange", listener: () => void) => void;
};

let token: string | null = null;

/** The invitation token of the last link opened, kept in memory only. */
export const invitationToken = () => token;
/** A link is used once: forget it after it is accepted or turned down. */
export const forgetInvitation = () => {
  token = null;
};

// A practice copy's owner opens her own link here, to be the invited person.
let asTara = false;
export const openAsTara = () => {
  asTara = true;
};
export const wantsTara = () => asTara;
export const forgetTara = () => {
  asTara = false;
};

// The token is a secret: it must not stay in the address bar or the history.
// Call this before anything renders, so this listener also runs first.
export function watchInvitation(tab: Tab) {
  const take = () => {
    const found = /^#\/join\/(.+)$/.exec(tab.location.hash);
    if (!found) return;
    token = found[1];
    const { pathname, search } = tab.location;
    tab.history.replaceState(null, "", `${pathname}${search}#/join`);
  };
  take();
  tab.addEventListener("hashchange", take);
}

/** True when the screen's heading is a new one, not the first or the same. */
export function headingChanges() {
  let last: string | null = null;
  return (heading: string | null) => {
    if (heading === null || heading === last) return false;
    const changed = last !== null;
    last = heading;
    return changed;
  };
}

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

const titles: Partial<Record<Route["page"], string>> = {
  home: "SvaGrant",
  missing: "This page does not exist - SvaGrant",
};

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => location.hash);
  const route = useMemo(() => parse(hash), [hash]);
  const previous = useRef<Route["page"]>("home");
  // Not an effect cleanup: StrictMode would cancel the focus on a first load.
  const giveUp = useRef(() => {});

  useEffect(() => {
    if (previous.current === route.page) return;
    previous.current = route.page;
    giveUp.current();
    const title = titles[route.page];
    if (title) document.title = title;
    // The section a landing link names did not exist when the hash changed.
    const section =
      route.page === "home" ? document.getElementById(hash.slice(1)) : null;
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
  }, [route, hash]);

  return route;
}
