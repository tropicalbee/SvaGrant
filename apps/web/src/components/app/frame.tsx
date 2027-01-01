import { useEffect, useReducer, useRef } from "react";
import { Menu, Moon, Sun, X } from "lucide-react";

import { Brand, notice, ThemeToggle, useTheme } from "@/components/app/brand";
import { isOutside, menuReducer } from "@/components/menu";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { headingChanges } from "@/route";

export type Screen = "visits" | "wallet" | "developer" | "desk";

type Link = { href: string; label: string; screen?: Screen };

const about: Link = { href: "#top", label: "About SvaGrant" };
const developer: Link = {
  href: "#/developer",
  label: "Developer view",
  screen: "developer",
};
const citizenLinks: Link[] = [
  { href: "#/visits", label: "Home", screen: "visits" },
  { href: "#/wallet", label: "ID wallet", screen: "wallet" },
  developer,
];
const deskLink: Link = { href: "#/desk", label: "Front desk", screen: "desk" };

export type Person = { name: string; face?: string };

/** The drawn face, or the first letter for a person without one. */
function Face({ person, className }: { person: Person; className?: string }) {
  const round = "size-8 shrink-0 rounded-full border";
  return person.face ? (
    <img
      src={person.face}
      alt=""
      width={32}
      height={32}
      className={cn(round, "bg-photo", className)}
    />
  ) : (
    <span
      aria-hidden="true"
      className={cn(
        round,
        "flex items-center justify-center bg-muted",
        className,
      )}
    >
      {person.name.charAt(0)}
    </span>
  );
}

const menuRow = "flex min-h-12 items-center rounded-md px-2";

const out =
  "min-h-11 cursor-pointer px-1 text-frame whitespace-nowrap underline underline-offset-4";

// The frame of every screen that is not the landing page.
export function Frame({
  current,
  person,
  onSignOut,
  signOutLabel = "Sign out",
  children,
}: {
  current?: Screen;
  person?: Person;
  onSignOut?: () => void;
  signOutLabel?: string;
  children: React.ReactNode;
}) {
  // The hospital desk has its own name and no phone menu.
  const desk = current === "desk";
  const links = desk ? [deskLink] : citizenLinks;
  const footer = desk ? [deskLink, developer, about] : [...links, about];
  const home = desk ? "#/desk" : "#top";
  const name = desk ? "Demo Hospital" : "SvaGrant";

  const [open, send] = useReducer(menuReducer, false);
  const { dark, toggle } = useTheme();
  const header = useRef<HTMLElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLElement>(null);

  useEffect(() => send("route"), [current]);

  useEffect(() => {
    if (!open) return;
    const press = (event: PointerEvent) => {
      if (isOutside(header.current!, event.target as Node)) send("outside");
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      send("escape");
      button.current?.focus();
    };
    document.addEventListener("pointerdown", press);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", press);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  // After an answer the screen has a new h1: move focus there, so that a
  // screen reader reads the result.
  useEffect(() => {
    const box = main.current!;
    const changed = headingChanges();
    const look = () => {
      const heading = box.querySelector("h1");
      if (!changed(heading?.textContent ?? null)) return;
      // A screen that only the server changed leaves the focus where it is.
      if (heading!.closest('[data-quiet="true"]')) return;
      heading!.tabIndex = -1;
      heading!.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    };
    look();
    const observer = new MutationObserver(look);
    observer.observe(box, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => observer.disconnect();
  }, []);

  return (
    <div className="flex min-h-dvh flex-col bg-page">
      {/* A plain #main would change the address, which picks the screen. */}
      <a
        href="#main"
        onClick={(event) => {
          event.preventDefault();
          main.current!.focus();
        }}
        className="absolute top-2 left-4 z-50 -translate-y-[200%] rounded-md bg-primary px-4 py-3 text-primary-foreground focus:translate-y-0"
      >
        Skip to the main part
      </a>
      <p className="border-b px-4 py-2 text-center text-frame text-muted-foreground">
        {notice}
      </p>
      <header
        ref={header}
        className="border-b"
        onClick={(event) => {
          if ((event.target as Element).closest("a")) send("link");
        }}
      >
        <div
          className={cn(
            "wrap flex h-14 items-center gap-3 min-[760px]:gap-8",
            // The developer page uses the whole width, and so does its header.
            current === "developer" && "max-w-none",
          )}
        >
          <Brand name={name} href={home} />
          <nav
            aria-label={desk ? "Hospital" : "Screens"}
            className="hidden gap-6 text-frame min-[760px]:flex"
          >
            {links.map((l) => (
              <a
                key={l.href}
                href={l.href}
                aria-current={l.screen === current ? "page" : undefined}
                className={cn(
                  "flex min-h-11 items-center",
                  l.screen === current
                    ? "font-medium"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {l.label}
              </a>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-1 text-frame min-[760px]:gap-3">
            {/* A phone row is full: there the moon and the name are in the
                menu. The desk has no menu and keeps its row. */}
            <ThemeToggle className={cn(!desk && "max-[759px]:hidden")} />
            {person && !desk && (
              <span
                role="img"
                aria-label={`Signed in as ${person.name}`}
                className="flex size-11 items-center justify-center min-[760px]:hidden"
              >
                <Face person={person} />
              </span>
            )}
            {person && (
              <Face
                person={person}
                className={
                  !desk
                    ? "max-[759px]:hidden"
                    : person.face
                      ? "max-[380px]:hidden"
                      : "max-[480px]:hidden"
                }
              />
            )}
            {person && (
              <span className={cn(!desk && "max-[759px]:hidden")}>
                {person.name}
              </span>
            )}
            {onSignOut && (
              <button
                type="button"
                onClick={onSignOut}
                className={cn(out, !desk && "max-[759px]:hidden")}
              >
                {signOutLabel}
              </button>
            )}
            {!desk && (
              <Button
                ref={button}
                variant="ghost"
                size="icon"
                className="size-11 min-[760px]:hidden"
                aria-expanded={open}
                aria-controls="menu"
                aria-label={open ? "Close menu" : "Open menu"}
                onClick={() => send("toggle")}
              >
                {open ? <X /> : <Menu />}
              </Button>
            )}
          </div>
        </div>
        {/* Hidden, not removed: a link taken out of the page during its own
            click does not navigate. */}
        {!desk && (
          <nav
            id="menu"
            aria-label="Menu"
            hidden={!open}
            className="border-t px-4 py-2 min-[760px]:hidden"
          >
            {person && (
              <p className={cn(menuRow, "justify-between gap-4")}>
                <span className="shrink-0 text-muted-foreground">
                  Signed in as
                </span>
                <span className="min-w-0 text-right break-words">
                  {person.name}
                </span>
              </p>
            )}
            {[...citizenLinks, about].map((l) => (
              <a
                key={l.href}
                href={l.href}
                aria-current={l.screen === current ? "page" : undefined}
                className={cn(
                  menuRow,
                  "aria-[current=page]:bg-muted aria-[current=page]:font-medium",
                )}
              >
                {l.label}
              </a>
            ))}
            <button
              type="button"
              role="switch"
              aria-checked={dark}
              onClick={toggle}
              className={cn(menuRow, "w-full cursor-pointer justify-between")}
            >
              Dark mode
              {dark ? (
                <Sun aria-hidden="true" className="size-4.5" />
              ) : (
                <Moon aria-hidden="true" className="size-4.5" />
              )}
            </button>
            {onSignOut && (
              <button
                type="button"
                onClick={() => {
                  send("link");
                  onSignOut();
                }}
                className={cn(menuRow, "w-full cursor-pointer text-left")}
              >
                {signOutLabel}
              </button>
            )}
          </nav>
        )}
      </header>
      <main ref={main} id="main" tabIndex={-1} className="flex-1 outline-none">
        {children}
      </main>
      {/* The developer page is one screenful of its own. */}
      <footer hidden={current === "developer"} className="border-t">
        <div className="wrap flex flex-wrap justify-between gap-x-8 gap-y-4 py-8 text-frame">
          <div>
            <Brand name={name} href={home} />
          </div>
          <nav aria-label="Footer" className="flex flex-wrap gap-x-6">
            {footer.map((l) => (
              <a
                key={l.href}
                href={l.href}
                className="flex min-h-11 items-center text-muted-foreground hover:text-foreground"
              >
                {l.label}
              </a>
            ))}
          </nav>
        </div>
      </footer>
    </div>
  );
}
