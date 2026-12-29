import { useState } from "react";
import { Moon, Sun } from "lucide-react";

import { LogoMark } from "@/components/logo-mark";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export const notice =
  "Demo with made-up identities. Not affiliated with UIDAI or any government body.";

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

export function ThemeToggle({ className }: { className?: string }) {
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
      className={cn("size-11", className)}
      onClick={toggle}
      aria-label={dark ? "Use light theme" : "Use dark theme"}
    >
      {dark ? <Sun /> : <Moon />}
    </Button>
  );
}
