// The calls, oldest first, drawn between who sent and who got each one. Where
// the main part is too narrow for the call names, it is a list.
import { cn } from "@/lib/utils";

import type { Lane, Run, RunCall } from "./model";

const columns =
  "@[600px]:grid @[600px]:grid-cols-[56px_minmax(0,1fr)_170px] @[600px]:items-center @[600px]:gap-3";

export const statusText = (call: RunCall) =>
  call.outcome ? `${call.status} ${call.outcome}` : String(call.status);

function Arrow({ call, lanes }: { call: RunCall; lanes: Lane[] }) {
  const centre = (lane: Lane) =>
    ((lanes.indexOf(lane) + 0.5) * 100) / lanes.length;
  const start = centre(call.from);
  const end = centre(call.to);
  const left = Math.min(start, end);
  const width = Math.abs(end - start);
  // Geist Mono is 0.6 em wide, so a name is kept inside the diagram.
  const half = `${call.name.length * 0.3}em + 4px`;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative hidden @[600px]:block",
        call.details ? "h-18" : "h-12",
      )}
    >
      {lanes.map((lane) => (
        <span
          key={lane}
          className="absolute inset-y-0 w-px bg-border"
          style={{ left: `${centre(lane)}%` }}
        />
      ))}
      <span
        className="absolute top-1 bg-card px-1 font-mono whitespace-nowrap group-hover:bg-muted group-aria-[current=true]:bg-muted"
        style={{
          left: `clamp(0px, calc(${left + width / 2}% - (${half})), calc(100% - 2 * (${half})))`,
        }}
      >
        {call.name}
      </span>
      <span
        className={cn(
          "absolute top-8 border-t border-foreground",
          call.details && "border-t-[3px]",
          call.refused && "border-dashed border-destructive",
        )}
        style={{ left: `${left}%`, width: `${width}%` }}
      />
      <svg
        viewBox="0 0 10 10"
        className={cn(
          "absolute top-8 size-2.5 -translate-y-1/2",
          call.refused
            ? "-translate-x-1/2 bg-card text-destructive"
            : end > start
              ? "-translate-x-full fill-foreground"
              : "rotate-180 fill-foreground",
        )}
        style={{ left: `${end}%` }}
      >
        {call.refused ? (
          <path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" strokeWidth="1.8" />
        ) : (
          <path d="M0 0l10 5-10 5z" />
        )}
      </svg>
      {call.details && (
        <span
          className="absolute top-10 -translate-x-1/2 rounded-sm bg-tag px-1.5 whitespace-nowrap text-tag-foreground"
          style={{ left: `${left + width / 2}%` }}
        >
          {call.details} personal details
        </span>
      )}
    </span>
  );
}

export function Diagram({
  run,
  calls,
  selected,
  onSelect,
}: {
  run: Run;
  calls: RunCall[];
  selected?: string;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="@container text-frame">
      {run.truncated && (
        <p className="mb-2">
          Only the newest calls are kept. Older ones are gone.
        </p>
      )}
      {/* The list says both in words. */}
      <p className="mb-2 hidden flex-wrap gap-x-6 gap-y-1 text-muted-foreground @[600px]:flex">
        {run.calls.some((call) => call.details) && (
          <span className="inline-flex items-center gap-2">
            <span className="w-7 border-t-[3px] border-foreground" />
            Carries personal details
          </span>
        )}
        <span className="inline-flex items-center gap-2">
          <span className="w-7 border-t border-dashed border-destructive" />
          Refused
        </span>
      </p>
      <div className="overflow-hidden rounded-xl border bg-card">
        <div
          aria-hidden="true"
          className={cn("hidden border-b px-4 text-muted-foreground", columns)}
        >
          <span className="py-2.5">Time</span>
          <span
            className="grid text-center font-medium whitespace-nowrap text-foreground"
            style={{
              gridTemplateColumns: `repeat(${run.lanes.length}, minmax(0, 1fr))`,
            }}
          >
            {run.lanes.map((lane) => (
              <span key={lane}>{run.names[lane]}</span>
            ))}
          </span>
          <span className="text-right">Answer</span>
        </div>
        <ol aria-label="Calls in order. Up and down move between them.">
          {calls.map((call) => {
            const route = `${run.names[call.from]} to ${run.names[call.to]}`;
            const time = `+${call.seconds.toFixed(1)} s`;
            return (
              <li
                key={call.id}
                className="border-b last:border-b-0 @[600px]:border-b-0"
              >
                <button
                  type="button"
                  data-call={call.id}
                  aria-current={call.id === selected ? "true" : undefined}
                  aria-label={`${time}, ${route}, ${call.name}, ${
                    call.refused ? "refused, " : ""
                  }${statusText(call)}`}
                  onClick={() => onSelect(call.id)}
                  className={cn(
                    "group grid min-h-12 w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-1 p-4 text-left hover:bg-muted focus-visible:-outline-offset-2 aria-[current=true]:bg-muted @[600px]:py-0",
                    columns,
                  )}
                >
                  <span className="order-2 text-muted-foreground tabular-nums @[600px]:order-none">
                    {time}
                  </span>
                  <span className="order-1 min-w-0 @[600px]:hidden">
                    <span className="block font-mono font-medium break-all">
                      {call.name}
                    </span>
                    <span className="mt-1 block text-muted-foreground">
                      {route}
                      {call.details ? `, ${call.details} personal details` : ""}
                    </span>
                  </span>
                  <Arrow call={call} lanes={run.lanes} />
                  <span
                    className={cn(
                      "order-3 col-span-2 font-mono [overflow-wrap:anywhere] @[600px]:order-none @[600px]:col-span-1 @[600px]:text-right",
                      call.refused && "font-medium text-destructive",
                    )}
                  >
                    {statusText(call)}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
        {!calls.length && (
          <p className="px-4 py-8 text-muted-foreground">
            No call matches. Clear the filter to see all of them.
          </p>
        )}
      </div>
    </div>
  );
}
