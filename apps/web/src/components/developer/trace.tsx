import { Fragment, useRef } from "react";

import { AgentMark } from "@/components/agent-mark";
import { LANES, LANE_NAMES, type Call, type Lane } from "@/trace-data";

const columns =
  "md:grid md:grid-cols-[3.5rem_minmax(0,1fr)_10.5rem] md:items-center";

// Each lane is a quarter of the diagram; its line runs down the middle.
const centre = (lane: Lane) => 12.5 + 25 * LANES.indexOf(lane);

const offset = (call: Call) => `+${call.seconds.toFixed(1)} s`;

const statusText = (call: Call) =>
  call.outcome ? `${call.status} ${call.outcome}` : String(call.status);

function Arrow({ call }: { call: Call }) {
  const start = centre(call.from);
  const end = centre(call.to);
  const left = Math.min(start, end);
  const width = Math.abs(end - start);
  return (
    <span aria-hidden="true" className="relative hidden h-11 md:block">
      {LANES.map((lane) => (
        <span
          key={lane}
          className="absolute inset-y-0 w-px bg-border"
          style={{ left: `${centre(lane)}%` }}
        />
      ))}
      <span
        className="absolute top-1 -translate-x-1/2 bg-card px-1 font-mono text-frame leading-4 whitespace-nowrap group-aria-[current=true]:bg-muted"
        style={{ left: `${left + width / 2}%` }}
      >
        {call.name}
      </span>
      <span
        className={`absolute top-7 -translate-y-1/2 border-foreground ${
          call.details ? "border-t-[3px]" : "border-t"
        } ${call.refused ? "border-dashed" : ""}`}
        style={{ left: `${left}%`, width: `${width}%` }}
      />
      {call.refused ? (
        <svg
          viewBox="0 0 10 10"
          className="absolute top-7 size-2.5 -translate-x-1/2 -translate-y-1/2 bg-card text-destructive group-aria-[current=true]:bg-muted"
          style={{ left: `${end}%` }}
        >
          <path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      ) : (
        <svg
          viewBox="0 0 8 10"
          className={`absolute top-7 h-2.5 w-2 -translate-y-1/2 fill-foreground ${
            end > start ? "-translate-x-full" : "rotate-180"
          }`}
          style={{ left: `${end}%` }}
        >
          <path d="M0 0l8 5-8 5z" />
        </svg>
      )}
      {call.details && (
        <span
          className="absolute top-[31px] -translate-x-1/2 text-frame leading-3 font-semibold whitespace-nowrap"
          style={{ left: `${left + width / 2}%` }}
        >
          {call.details} details
        </span>
      )}
    </span>
  );
}

export function Trace({
  calls,
  selected,
  onSelect,
  detail,
}: {
  calls: Call[];
  selected: string;
  onSelect: (id: string) => void;
  /** Shown under the chosen row when there is no room beside the trace. */
  detail: React.ReactNode;
}) {
  const rows = useRef(new Map<string, HTMLButtonElement>());

  const move = (event: React.KeyboardEvent, index: number) => {
    const targets: Record<string, number> = {
      ArrowDown: index + 1,
      ArrowUp: index - 1,
      Home: 0,
      End: calls.length - 1,
    };
    const target = targets[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const next = calls[target];
    if (!next) return;
    onSelect(next.id);
    rows.current.get(next.id)?.focus();
  };

  return (
    <div className="rounded-xl border bg-card">
      <div
        aria-hidden="true"
        className={`sticky top-14 z-10 hidden rounded-t-xl border-b bg-card px-3 ${columns}`}
      >
        <span className="text-frame text-muted-foreground">Time</span>
        <span className="grid grid-cols-4 py-2 text-center text-frame font-medium">
          {LANES.map((lane) => (
            <span
              key={lane}
              className="flex items-center justify-center gap-1.5"
            >
              {lane === "agent" && <AgentMark size={20} />}
              {LANE_NAMES[lane]}
            </span>
          ))}
        </span>
        <span className="text-right text-frame text-muted-foreground">
          Status
        </span>
      </div>
      <ol aria-label="Calls in order. Arrow keys move between them.">
        {calls.map((call, index) => {
          const current = call.id === selected;
          const route = `${LANE_NAMES[call.from]} to ${LANE_NAMES[call.to]}`;
          return (
            <Fragment key={call.id}>
              <li className="border-b last:border-b-0 md:border-b-0">
                <button
                  type="button"
                  ref={(node) => {
                    if (node) rows.current.set(call.id, node);
                    else rows.current.delete(call.id);
                  }}
                  tabIndex={current ? 0 : -1}
                  aria-current={current ? "true" : undefined}
                  aria-label={`${offset(call)}, ${route}, ${call.name}, ${
                    call.refused ? "refused, " : ""
                  }${statusText(call)}${
                    call.details ? `, ${call.details} details` : ""
                  }`}
                  onClick={() => onSelect(call.id)}
                  onKeyDown={(event) => move(event, index)}
                  className={`group block min-h-11 w-full px-3 py-2 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring md:py-0 ${columns} ${
                    current ? "bg-muted" : "hover:bg-muted"
                  }`}
                >
                  <span className="flex justify-between gap-2 text-frame text-muted-foreground tabular-nums">
                    <span>{offset(call)}</span>
                    <span className="md:hidden">
                      {route}
                      {call.details ? `, ${call.details} details` : ""}
                    </span>
                  </span>
                  <Arrow call={call} />
                  <span className="flex flex-wrap items-baseline justify-between gap-x-3 md:justify-end">
                    <span className="font-mono text-frame break-all md:hidden">
                      {call.name}
                    </span>
                    <span
                      className={`font-mono text-frame ${
                        call.refused
                          ? "font-semibold text-destructive"
                          : "text-muted-foreground"
                      }`}
                    >
                      {statusText(call)}
                    </span>
                  </span>
                </button>
              </li>
              {current && detail && <li className="border-y">{detail}</li>}
            </Fragment>
          );
        })}
      </ol>
    </div>
  );
}
