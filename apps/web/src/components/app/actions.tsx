import type { LucideIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type Answer = {
  label: string;
  onClick?: () => void;
  /** The answer only goes somewhere. */
  href?: string;
  type?: "submit";
  icon?: LucideIcon;
  /** A second button that is not the main answer. */
  outline?: boolean;
};

// The "no" button comes first and is as easy to press. Two have the same width
// and stand under each other below 560 px; a lone one is only as wide as its
// words from 760 px up.
export function Actions({
  no,
  yes,
  sending,
  className,
}: {
  no?: Answer;
  yes?: Answer;
  /** Which answer is on its way: then neither button can be pressed. */
  sending?: "no" | "yes";
  className?: string;
}) {
  const two = Boolean(no && yes);
  const button = (answer: Answer, side: "no" | "yes") => {
    const busy = sending === side;
    const props = {
      size: "app" as const,
      variant:
        side === "yes" && !answer.outline
          ? ("default" as const)
          : ("outline" as const),
      className: cn(
        "whitespace-normal",
        two && "min-[560px]:flex-1 min-[560px]:basis-0",
      ),
    };
    const Icon = answer.icon;
    const words = (
      <>
        {Icon && <Icon aria-hidden="true" className="size-5" />}
        {answer.label}
      </>
    );
    if (answer.href && !sending) {
      return (
        <Button asChild {...props}>
          <a href={answer.href} onClick={answer.onClick}>
            {words}
          </a>
        </Button>
      );
    }
    return (
      <Button
        {...props}
        // A submit button would still send the form a second time.
        type={sending ? "button" : (answer.type ?? "button")}
        onClick={sending ? undefined : answer.onClick}
        disabled={Boolean(sending) && !busy}
        aria-disabled={busy || undefined}
      >
        {busy ? "Sending your answer" : words}
      </Button>
    );
  };
  return (
    <div
      className={cn(
        "flex flex-col gap-3",
        two ? "min-[560px]:flex-row" : "min-[760px]:items-start",
        className,
      )}
    >
      {no && button(no, "no")}
      {yes && button(yes, "yes")}
    </div>
  );
}
