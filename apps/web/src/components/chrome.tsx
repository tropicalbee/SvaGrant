import { useState } from "react";
import { Moon, ShieldCheck, Sun } from "lucide-react";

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

// compact: four header items do not fit a narrow phone with the name shown.
function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <a href="#top" className="flex items-center gap-2 font-semibold">
      <ShieldCheck className="size-5" strokeWidth={1.75} aria-hidden="true" />
      <span className={cn(compact && "max-[419px]:sr-only")}>SvaGrant</span>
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
      onClick={toggle}
      aria-label={dark ? "Use light theme" : "Use dark theme"}
    >
      {dark ? <Sun /> : <Moon />}
    </Button>
  );
}

export function Header({ route }: { route: Route }) {
  const home = route === "home";
  return (
    <>
      <p className="border-b px-4 py-2 text-center text-[13px] text-muted-foreground">
        {notice}
      </p>
      <header className="sticky top-0 z-40 border-b bg-page">
        <div className="wrap flex h-14 items-center gap-3 sm:gap-8">
          <Logo compact={!home} />
          {home ? (
            <nav aria-label="Sections" className="hidden gap-6 text-sm md:flex">
              {links.map((l) => (
                <a key={l.href} href={l.href} className={linkClass}>
                  {l.label}
                </a>
              ))}
            </nav>
          ) : (
            <nav aria-label="Screens" className="flex gap-3 text-sm sm:gap-6">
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
              <Button asChild>
                <a href="#demo">Try the demo</a>
              </Button>
            )}
          </div>
        </div>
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
            <a key={l.href} href={l.href} className={linkClass}>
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
