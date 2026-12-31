import { ChevronRight, type LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";

export function ChoiceList({ children }: { children: React.ReactNode }) {
  return (
    <ul className="min-w-0 divide-y overflow-hidden rounded-xl border bg-card">
      {children}
    </ul>
  );
}

const row =
  "grid min-h-21 w-full cursor-pointer items-center gap-4 p-4 text-left hover:bg-muted focus-visible:-outline-offset-2 min-[760px]:min-h-16 min-[760px]:gap-5 min-[760px]:px-6 min-[760px]:py-3";

// A choice carries its short answer already.
export function ChoiceRow({
  icon: Icon,
  name,
  answer,
  href,
  onClick,
}: {
  icon?: LucideIcon | React.ComponentType<{ size?: number }>;
  name: string;
  answer: React.ReactNode;
  href?: string;
  onClick?: () => void;
}) {
  const classes = cn(
    row,
    Icon
      ? "grid-cols-[22px_minmax(0,1fr)_18px]"
      : "grid-cols-[minmax(0,1fr)_18px]",
  );
  const content = (
    <>
      {Icon && <Icon size={22} aria-hidden="true" />}
      <span className="min-w-0">
        <span className="block text-head font-medium">{name}</span>
        <span className="block text-pretty text-muted-foreground">
          {answer}
        </span>
      </span>
      <ChevronRight size={18} aria-hidden="true" />
    </>
  );
  return (
    <li>
      {href ? (
        <a href={href} onClick={onClick} className={classes}>
          {content}
        </a>
      ) : (
        <button type="button" onClick={onClick} className={classes}>
          {content}
        </button>
      )}
    </li>
  );
}
