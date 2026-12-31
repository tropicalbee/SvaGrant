import { CircleAlert, CircleCheck, CircleX } from "lucide-react";

import { column, Facts, Panel } from "@/components/app/page";

const icons = { ok: CircleCheck, no: CircleX, warn: CircleAlert };

// The ring turns, except for a person who asked for less motion.
function Ring() {
  return (
    <svg
      width={28}
      height={28}
      viewBox="0 0 24 24"
      fill="none"
      strokeWidth={2}
      strokeLinecap="round"
      aria-hidden="true"
      className="motion-safe:animate-spin motion-safe:[animation-duration:1.2s]"
    >
      <circle cx="12" cy="12" r="9" className="stroke-border" />
      <path d="M12 3a9 9 0 0 1 9 9" stroke="currentColor" />
    </svg>
  );
}

// What happened, what did not change, and what to press. It is the whole
// screen, so its title is the h1.
export function ResultPanel({
  icon,
  title,
  text,
  note,
  facts,
  status,
  children,
}: {
  icon: keyof typeof icons | "busy";
  title: string;
  text: React.ReactNode;
  note?: React.ReactNode;
  status?: boolean;
  /** Rows under the words, as on the page of what it is about. */
  facts?: React.ComponentProps<typeof Facts>["items"];
  /** The buttons. */
  children?: React.ReactNode;
}) {
  const Icon = icon === "busy" ? null : icons[icon];
  return (
    <div className={column}>
      <Panel className="px-4 py-6 min-[760px]:px-6 min-[760px]:py-8">
        {Icon ? <Icon aria-hidden="true" className="size-7" /> : <Ring />}
        <h1
          tabIndex={-1}
          className="mt-3 text-title font-semibold text-balance"
        >
          {title}
        </h1>
        <div role={status ? "status" : undefined}>
          <p className="mt-3 text-head leading-normal">{text}</p>
          {note && <p className="mt-2 text-muted-foreground">{note}</p>}
        </div>
        {facts && (
          <div className="-mx-4 mt-4 border-y min-[760px]:-mx-6">
            <Facts items={facts} />
          </div>
        )}
        {children && <div className="mt-6">{children}</div>}
      </Panel>
    </div>
  );
}

// The hospital or the AI agent is working: who, and on what.
export function Waiting(
  props: Omit<Parameters<typeof ResultPanel>[0], "icon" | "status">,
) {
  return <ResultPanel icon="busy" status {...props} />;
}
