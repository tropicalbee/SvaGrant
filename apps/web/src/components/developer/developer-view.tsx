import { useState, useSyncExternalStore } from "react";

import { CALLS, WORKFLOW_ID, WORKFLOW_STATE } from "@/trace-data";

import { Inspector } from "./inspector";
import { Proof, policyLineId } from "./proof";
import { Results } from "./results";
import { Trace } from "./trace";

// Room for the inspector beside the trace.
const wide = "(min-width: 80rem)";

function useWide() {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(wide);
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => window.matchMedia(wide).matches,
  );
}

const refused = CALLS.filter((call) => call.refused);
// Details count only if a call that touches the agent carries them.
const agentDetails = CALLS.filter(
  (call) => call.from === "agent" || call.to === "agent",
).reduce((sum, call) => sum + (call.details ?? 0), 0);

const filters = [
  { key: "all", label: "All", calls: CALLS },
  { key: "refused", label: "Refused", calls: refused },
] as const;

export function DeveloperView() {
  const [filter, setFilter] = useState<"all" | "refused">("all");
  const [selected, setSelected] = useState(CALLS[0]!.id);
  const [copied, setCopied] = useState("");
  const beside = useWide();

  const calls = filter === "all" ? CALLS : refused;
  const call = calls.find((item) => item.id === selected) ?? calls[0]!;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(WORKFLOW_ID);
      setCopied("Copied");
    } catch {
      setCopied(`Copy failed. The id is ${WORKFLOW_ID}`);
    }
  };

  const showLines = (line: number) => {
    const target = document.getElementById(policyLineId(line));
    target?.scrollIntoView({ block: "center" });
    target?.focus({ preventScroll: true });
  };

  const inspector = <Inspector call={call} onShowLines={showLines} />;

  return (
    <div className="wrap py-8 lg:py-12">
      <h1
        tabIndex={-1}
        className="outline-none text-title font-medium tracking-tight"
      >
        Workflow trace
      </h1>
      <p className="mt-2 text-body">
        {CALLS.length} calls, {refused.length} refused. The agent received{" "}
        {agentDetails === 0 ? "no" : agentDetails} personal details.
      </p>
      <p className="mt-1 text-frame text-muted-foreground">
        Sample data. Ids and times are made up; routes, states and codes are the
        gateway's. Sign-in, credential issuing, polling and slot lookup are left
        out.
      </p>

      <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-mono text-frame" title={WORKFLOW_ID}>
            {WORKFLOW_ID.slice(0, 8)}…{WORKFLOW_ID.slice(-4)}
          </span>
          <button
            type="button"
            aria-label="Copy workflow id"
            onClick={copy}
            className="min-h-11 rounded-md border px-3 text-frame transition-colors duration-150 hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
          >
            Copy
          </button>
          <span role="status" className="text-frame break-all">
            {copied}
          </span>
        </div>
        <span className="font-mono text-frame font-semibold">
          {WORKFLOW_STATE}
        </span>
        <div
          role="group"
          aria-label="Show calls"
          className="flex gap-2 sm:ml-auto"
        >
          {filters.map((item) => (
            <button
              key={item.key}
              type="button"
              aria-pressed={filter === item.key}
              onClick={() => {
                setFilter(item.key);
                if (!item.calls.some((entry) => entry.id === selected))
                  setSelected(item.calls[0]!.id);
              }}
              className={`min-h-11 rounded-md border px-3 text-frame transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-ring ${
                filter === item.key
                  ? "border-foreground bg-foreground text-background"
                  : "hover:bg-muted"
              }`}
            >
              {item.label} {item.calls.length}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-4 grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
        <Trace
          calls={calls}
          selected={call.id}
          onSelect={setSelected}
          detail={beside ? null : inspector}
        />
        {beside && (
          <aside
            aria-label="Selected call"
            tabIndex={0}
            className="sticky top-16 max-h-[calc(100dvh-5rem)] overflow-y-auto rounded-xl border bg-card focus-visible:outline-2 focus-visible:outline-ring"
          >
            {inspector}
          </aside>
        )}
      </div>

      <Proof lines={call.lines ?? []} callName={call.name} />
      <Results />
    </div>
  );
}
