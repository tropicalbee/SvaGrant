import { useEffect, useReducer, useRef, useState } from "react";
import { Menu, Moon, Sun, X } from "lucide-react";

import { LogoMark } from "@/components/logo-mark";
import { isOutside, menuReducer } from "@/components/menu";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { Route } from "@/route";

const notice =
  "Demo with made-up identities. Not affiliated with UIDAI or any government body.";

const links = [
  { href: "#why", label: "Why" },
  { href: "#demo", label: "How it works" },
  { href: "#features", label: "Features" },
  { href: "#developers", label: "Developers" },
  { href: "#faq", label: "FAQ" },
];

const screens: { route: Route; label: string }[] = [
  { route: "wallet", label: "Wallet" },
  { route: "developer", label: "Developer view" },
];

const footerLinks = [
  ...links,
  ...screens.map((s) => ({ href: `#/${s.route}`, label: s.label })),
];

const linkClass =
  "text-muted-foreground transition-colors duration-150 hover:text-foreground";

function Logo() {
  return (
    <a
      href="#top"
      className="flex min-h-11 items-center gap-2 font-semibold lg:min-h-0"
    >
      <LogoMark size={24} />
      <span>SvaGrant</span>
    </a>
  );
}

function ThemeToggle() {
  const [dark, setDark] = useState(() =>
    document.documentElement.classList.contains("dark"),
  );
  const toggle = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    try {
      localStorage.setItem("svagrant-theme", next ? "dark" : "light");
    } catch {
      /* storage unavailable: the choice lasts for this visit */
    }
  };
  return (
    <Button
      variant="ghost"
      size="icon"
      className="size-11 lg:size-9"
      onClick={toggle}
      aria-label={dark ? "Use light theme" : "Use dark theme"}
    >
      {dark ? <Sun /> : <Moon />}
    </Button>
  );
}

// The width from which the links fit in the bar (Tailwind lg).
const wide = "(min-width: 64rem)";

const rowClass =
  "flex min-h-12 items-center rounded-md px-2 text-base hover:bg-muted focus-visible:-outline-offset-2";

export function Header({ route }: { route: Route }) {
  const home = route === "home";
  const [open, send] = useReducer(menuReducer, false);
  const header = useRef<HTMLElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // Where the panel starts: the notice above the header may be on screen.
  const [top, setTop] = useState(0);

  useEffect(() => send("route"), [route]);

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

  const menuLinks = [
    ...(home ? [] : [{ href: "#top", label: "Home" }]),
    ...links,
    ...screens.map((s) => ({ href: `#/${s.route}`, label: s.label })),
  ];

  return (
    <>
      <p className="border-b px-4 py-2 text-center text-[13px] text-muted-foreground">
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
          <Logo />
          {home ? (
            <nav aria-label="Sections" className="hidden gap-6 text-sm lg:flex">
              {links.map((l) => (
                <a key={l.href} href={l.href} className={linkClass}>
                  {l.label}
                </a>
              ))}
            </nav>
          ) : (
            <nav aria-label="Screens" className="hidden gap-6 text-sm lg:flex">
              {screens.map((s) => (
                <a
                  key={s.route}
                  href={`#/${s.route}`}
                  aria-current={s.route === route ? "page" : undefined}
                  className={cn(
                    "flex min-h-11 items-center",
                    s.route === route ? "font-medium" : linkClass,
                  )}
                >
                  {s.label}
                </a>
              ))}
            </nav>
          )}
          <div className="ml-auto flex items-center gap-2">
            <ThemeToggle />
            {home && (
              <Button asChild className="h-11 max-sm:hidden lg:h-9">
                <a href="#demo">Try the demo</a>
              </Button>
            )}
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
            {menuLinks.map((l) => {
              const current = l.href === `#/${route}`;
              return (
                <li key={l.href}>
                  <a
                    href={l.href}
                    aria-current={current ? "page" : undefined}
                    className={cn(
                      rowClass,
                      current && "bg-muted font-semibold",
                    )}
                  >
                    {l.label}
                  </a>
                </li>
              );
            })}
            {home && (
              <li className="pt-2 sm:hidden">
                <Button asChild className="h-12 w-full text-base">
                  <a href="#demo">Try the demo</a>
                </Button>
              </li>
            )}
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
          <Logo />
          <p className="mt-2 text-sm text-muted-foreground">
            An identity and consent gateway for AI agents.
          </p>
        </div>
        <nav
          aria-label="Footer"
          className="flex flex-wrap gap-x-6 gap-y-2 text-sm"
        >
          {footerLinks.map((l) => (
            <a
              key={l.href}
              href={l.href}
              className={cn(linkClass, "flex min-h-11 items-center lg:min-h-0")}
            >
              {l.label}
            </a>
          ))}
        </nav>
      </div>
      <div className="border-t">
        <p className="wrap py-4 text-[13px] text-muted-foreground">{notice}</p>
      </div>
    </footer>
  );
}
