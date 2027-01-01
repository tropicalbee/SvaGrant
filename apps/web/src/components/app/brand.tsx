import { useSyncExternalStore } from "react";
import { Moon, Sun } from "lucide-react";

import { LogoMark } from "@/components/logo-mark";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { scripted } from "@/scripted/on";

export const notice = scripted
  ? "Scripted demo with made-up people. No real servers, no AI model. Not affiliated with UIDAI or any government body."
  : "Demo with made-up identities. Not affiliated with UIDAI or any government body.";

export function Brand({
  name = "SvaGrant",
  href = "#top",
}: {
  name?: string;
  href?: string;
}) {
  return (
    <a
      href={href}
      className="flex min-h-11 items-center gap-2 font-semibold whitespace-nowrap"
    >
      <LogoMark size={24} />
      <span>{name}</span>
    </a>
  );
}

const footerLink =
  "inline-flex min-h-11 items-center text-foreground underline underline-offset-4";

export function Footer({ hidden }: { hidden?: boolean }) {
  return (
    <footer hidden={hidden} className="border-t">
      <p className="wrap py-4 text-frame text-muted-foreground">
        Made by{" "}
        <a href="https://github.com/tropicalbee" className={footerLink}>
          tropicalbee
        </a>
        . The source code is on{" "}
        <a
          href="https://github.com/tropicalbee/SvaGrant"
          className={footerLink}
        >
          GitHub
        </a>
        .
      </p>
    </footer>
  );
}

// The page's class is the one truth, so that every switch on screen agrees.
const watch = (changed: () => void) => {
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, { attributeFilter: ["class"] });
  return () => observer.disconnect();
};

export function useTheme() {
  const dark = useSyncExternalStore(
    watch,
    () => document.documentElement.classList.contains("dark"),
    () => false,
  );
  const toggle = () => {
    const next = !dark;
    document.documentElement.classList.toggle("dark", next);
    try {
      localStorage.setItem("svagrant-theme", next ? "dark" : "light");
    } catch {
      /* storage unavailable: the choice lasts for this visit */
    }
  };
  return { dark, toggle };
}

export function ThemeToggle({ className }: { className?: string }) {
  const { dark, toggle } = useTheme();
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn("size-11", className)}
      onClick={toggle}
      aria-label={dark ? "Use light theme" : "Use dark theme"}
    >
      {dark ? <Sun /> : <Moon />}
    </Button>
  );
}
