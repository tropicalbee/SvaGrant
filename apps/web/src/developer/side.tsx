// The side panel: the runs, the views of one run and of the project. Closed, it
// is a strip of icons, each with a tooltip.
import { useState } from "react";
import {
  ArrowLeftRight,
  Ban,
  BarChart3,
  ChevronRight,
  FileText,
  Link2,
  PanelLeft,
  Play,
  ReceiptText,
  Wrench,
} from "lucide-react";

import { cn } from "@/lib/utils";

export type View =
  | "calls"
  | "refused"
  | "receipt"
  | "audit"
  | "policy"
  | "tools"
  | "results";

const VIEWS: Record<View, [string, typeof Play]> = {
  calls: ["Calls", ArrowLeftRight],
  refused: ["Refused calls", Ban],
  receipt: ["Receipt", ReceiptText],
  audit: ["Audit chain", Link2],
  policy: ["Policy", FileText],
  tools: ["MCP tools", Wrench],
  results: ["Measured results", BarChart3],
};

export interface RunLink {
  id: string;
  name: string;
  detail: string;
  href: string;
}

export const iconButton =
  "inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md hover:bg-muted disabled:cursor-not-allowed disabled:text-muted-foreground disabled:hover:bg-transparent";

const row =
  "flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-md py-1 pr-2 pl-3 text-left hover:bg-muted aria-[current=true]:bg-muted aria-[current=true]:font-medium";

export function Side({
  open,
  view,
  counts,
  runs,
  failed,
  current,
  onView,
  onToggle,
}: {
  open: boolean;
  view: View;
  counts: Partial<Record<View, number | string>>;
  runs: RunLink[];
  /** The runs could not be read: that is not the same as none. */
  failed?: boolean;
  current?: string;
  onView: (view: View) => void;
  onToggle: () => void;
}) {
  const [shut, setShut] = useState<Record<string, boolean>>({});

  const item = (key: View) => {
    const [name, Icon] = VIEWS[key];
    return (
      <li key={key}>
        <button
          type="button"
          title={name}
          aria-label={open ? undefined : name}
          aria-current={view === key ? "true" : undefined}
          onClick={() => onView(key)}
          className={cn(row, !open && "justify-center px-0")}
        >
          <Icon aria-hidden="true" className="size-4.5 shrink-0" />
          {open && <span className="min-w-0 flex-1">{name}</span>}
          {open && (
            <span className="text-muted-foreground">{counts[key]}</span>
          )}
        </button>
      </li>
    );
  };

  const group = (key: string, name: string, children: React.ReactNode) =>
    open ? (
      <>
        <button
          type="button"
          aria-expanded={!shut[key]}
          onClick={() => setShut({ ...shut, [key]: !shut[key] })}
          className="flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-md px-2 font-medium text-muted-foreground hover:bg-muted"
        >
          <ChevronRight
            aria-hidden="true"
            className={cn("size-4", !shut[key] && "rotate-90")}
          />
          {name}
        </button>
        <ul hidden={shut[key]}>{children}</ul>
      </>
    ) : (
      <ul className="border-t">{children}</ul>
    );

  return (
    <nav aria-label="Explorer" className="p-2 text-frame">
      <div
        className={cn(
          "flex items-center",
          open ? "justify-between pl-2" : "justify-center",
        )}
      >
        {open && <span className="font-medium">Explorer</span>}
        <button
          type="button"
          data-focus="side"
          className={iconButton}
          aria-expanded={open}
          aria-label={open ? "Close the side panel" : "Open the side panel"}
          title={`${open ? "Close" : "Open"} the side panel (Ctrl B)`}
          onClick={onToggle}
        >
          <PanelLeft aria-hidden="true" className="size-5" />
        </button>
      </div>
      {open &&
        group(
          "runs",
          "Runs",
          runs.length ? (
            runs.map((run) => (
              <li key={run.id}>
                <a
                  href={run.href}
                  aria-current={run.id === current ? "true" : undefined}
                  className={row}
                >
                  <Play aria-hidden="true" className="size-4.5 shrink-0" />
                  <span>
                    <span className="block">{run.name}</span>
                    <span className="block text-muted-foreground">
                      {run.detail}
                    </span>
                  </span>
                </a>
              </li>
            ))
          ) : (
            <li className="px-4 py-2 text-muted-foreground">
              {failed ? "Did not load" : "None yet"}
            </li>
          ),
        )}
      {group(
        "run",
        "This run",
        (["calls", "refused", "receipt", "audit"] as const).map(item),
      )}
      {group(
        "project",
        "Project",
        (["policy", "tools", "results"] as const).map(item),
      )}
    </nav>
  );
}
