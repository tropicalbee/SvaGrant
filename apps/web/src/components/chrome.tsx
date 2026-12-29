import { useEffect, useReducer, useRef, useState } from "react";
import { Menu, X } from "lucide-react";

import { Brand, notice, ThemeToggle } from "@/components/app/brand";
import { isOutside, menuReducer } from "@/components/menu";
import { Button } from "@/components/ui/button";

// The header and footer of the landing page.
const links = [
  { href: "#why", label: "Why" },
  { href: "#how", label: "How it works" },
  { href: "#features", label: "Features" },
  { href: "#developers", label: "Developers" },
  { href: "#faq", label: "FAQ" },
];

const screens = [
  { href: "#/wallet", label: "ID wallet" },
  { href: "#/developer", label: "Developer view" },
];

const footerLinks = [
  ...links,
  { href: "#/visits", label: "Visits" },
  screens[0],
  { href: "#/desk", label: "Front desk" },
  screens[1],
];

const linkClass =
  "text-muted-foreground transition-colors duration-150 hover:text-foreground";

// The width from which the links fit in the bar (Tailwind lg).
const wide = "(min-width: 64rem)";

const rowClass =
  "flex min-h-12 items-center rounded-md px-2 hover:bg-muted focus-visible:-outline-offset-2";

export function Header() {
  const [open, send] = useReducer(menuReducer, false);
  const header = useRef<HTMLElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // Where the panel starts: the notice above the header may be on screen.
  const [top, setTop] = useState(0);

  useEffect(() => {
    if (!open) return;
    const query = window.matchMedia(wide);
    const measure = () => {
      if (query.matches) send("wide");
      else setTop(header.current!.getBoundingClientRect().bottom);
    };
    const press = (event: PointerEvent) => {
      if (isOutside(header.current!, event.target as Node)) send("outside");
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      send("escape");
      button.current?.focus();
    };
    const root = document.documentElement;
    root.style.overflow = "hidden";
    measure();
    query.addEventListener("change", measure);
    window.addEventListener("resize", measure);
    document.addEventListener("pointerdown", press);
    document.addEventListener("keydown", key);
    return () => {
      root.style.overflow = "";
      query.removeEventListener("change", measure);
      window.removeEventListener("resize", measure);
      document.removeEventListener("pointerdown", press);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  return (
    <>
      <p className="border-b px-4 py-2 text-center text-frame text-muted-foreground">
        {notice}
      </p>
      <header
        ref={header}
        className="sticky top-0 z-40 border-b bg-page"
        onClick={(event) => {
          if ((event.target as Element).closest("a")) send("link");
        }}
        onBlur={(event) => {
          if (isOutside(event.currentTarget, event.relatedTarget))
            send("outside");
        }}
      >
        <div className="wrap flex h-14 items-center gap-3 sm:gap-8">
          <Brand />
          <nav
            aria-label="Sections"
            className="hidden gap-6 text-frame lg:flex"
          >
            {links.map((l) => (
              <a
                key={l.href}
                href={l.href}
                className={`${linkClass} flex min-h-11 items-center`}
              >
                {l.label}
              </a>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <ThemeToggle />
            <Button asChild size="app" className="max-sm:hidden">
              <a href="#/start">Try it as Meera</a>
            </Button>
            <Button
              ref={button}
              variant="ghost"
              size="icon"
              className="size-11 lg:hidden"
              aria-expanded={open}
              aria-controls="menu"
              aria-label={open ? "Close menu" : "Open menu"}
              onClick={() => send("toggle")}
            >
              {open ? <X /> : <Menu />}
            </Button>
          </div>
        </div>
        {/* Hidden, not removed: a link taken out of the page during its own
            click does not navigate. */}
        <nav
          id="menu"
          aria-label="Menu"
          hidden={!open}
          className="absolute inset-x-0 top-full animate-in overflow-y-auto overscroll-contain border-b bg-page duration-150 fade-in lg:hidden"
          style={{ maxHeight: `calc(100dvh - ${top}px)` }}
        >
          <ul className="wrap py-2">
            {[...links, ...screens].map((l) => (
              <li key={l.href}>
                <a href={l.href} className={rowClass}>
                  {l.label}
                </a>
              </li>
            ))}
            <li className="pt-2 sm:hidden">
              <Button asChild size="app" className="w-full">
                <a href="#/start">Try it as Meera</a>
              </Button>
            </li>
          </ul>
        </nav>
      </header>
    </>
  );
}

export function Footer() {
  return (
    <footer>
      <div className="wrap flex flex-col gap-6 py-10 md:flex-row md:items-start md:justify-between">
        <div>
          <Brand />
          <p className="text-frame text-muted-foreground">
            An identity and consent gateway for AI agents.
          </p>
        </div>
        <nav
          aria-label="Footer"
          className="flex flex-wrap gap-x-6 text-frame"
        >
          {footerLinks.map((l) => (
            <a
              key={l.href}
              href={l.href}
              className={`${linkClass} flex min-h-11 items-center`}
            >
              {l.label}
            </a>
          ))}
        </nav>
      </div>
      <div className="border-t">
        <p className="wrap py-4 text-frame text-muted-foreground">{notice}</p>
      </div>
    </footer>
  );
}
