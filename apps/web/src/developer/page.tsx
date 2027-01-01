// The developer page: three parts under the normal header (docs/DESIGN.md,
// "Developer page"). Signed in, it shows the visitor's own workflows from the
// trace route; else the sample run.
import { useEffect, useRef, useState } from "react";
import { PanelLeft, PanelRight } from "lucide-react";

import { booking, session } from "@/api/browser";
import { names } from "@/api/session";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { stamp } from "@/booking/history";
import { cn } from "@/lib/utils";
import { useLoad, useTitle } from "@/screens/use";

import { Details } from "./details";
import { Diagram, statusText } from "./diagram";
import {
  clamp,
  keyAction,
  LIMITS,
  liveRun,
  readPrefs,
  sampleRun,
  stateWord,
  TOOLS,
  type Prefs,
  type Run,
} from "./model";
import { Side, type RunLink, type View } from "./side";
import { Audit, Heading, Policy, Receipt, Results, Tools } from "./views";

const STORE = "svagrant-developer";
const overlayQuery = "(max-width: 1180px)";

interface Loaded {
  run?: Run;
  runs: RunLink[];
  current?: string;
}

const sampleLink: RunLink = {
  id: "sample",
  name: "Book a visit",
  detail: "Sample run. Booked.",
  href: "#/developer",
};

async function sample(): Promise<Loaded> {
  return {
    run: await sampleRun(session.now()),
    runs: [sampleLink],
    current: "sample",
  };
}

export async function load(id?: string): Promise<Loaded> {
  const person = session.who();
  if (!person || session.expired()) return sample();
  try {
    const own = (await booking.gateway.workflows()).filter(
      (item) => item.subject_ref !== undefined,
    );
    // Which cancelled ones had been booked: one read for the whole list.
    const cancelled = new Set(
      own.some((item) => item.state === "CANCELLED")
        ? (await booking.gateway.bookings())
            .filter((made) => made.cancelled_at)
            .map((made) => made.workflow_id)
        : [],
    );
    const runs = own.map((item) => ({
      id: item.workflow_id,
      name: "Book a visit",
      detail: `${stamp(item.created_at, session.now())}. ${stateWord(item.state, cancelled.has(item.workflow_id))}.`,
      href: `#/developer/${item.workflow_id}`,
    }));
    const current = id ?? own[0]?.workflow_id;
    if (!current) return { runs };
    const trace = await booking.gateway.trace(current);
    const made =
      own.find((item) => item.workflow_id === current)?.created_at ??
      trace.calls[0]?.at ??
      new Date(session.now()).toISOString();
    return {
      run: liveRun(trace, made, names[person], session.now()),
      runs,
      current,
    };
  } catch (error) {
    // Nobody to show the runs of: the sample stands in.
    const code = (error as { code?: string }).code;
    if (code === "SIGNED_OUT" || code === "GUEST_ENDED") return sample();
    throw error;
  }
}

function useMedia(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const change = () => setMatches(media.matches);
    change();
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, [query]);
  return matches;
}

export function DeveloperPage({ id }: { id?: string }) {
  const data = useLoad(() => load(id), `developer-${id ?? ""}`, 10_000);
  const [prefs, setPrefs] = useState<Prefs>(() => {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(STORE);
    } catch {
      /* no storage: the defaults */
    }
    return readPrefs(stored, window.innerWidth);
  });
  const [view, setView] = useState<View>("calls");
  const [selected, setSelected] = useState<string>();
  const [filter, setFilter] = useState("");
  const [hit, setHit] = useState<[number, number]>();
  const overlay = useMedia(overlayQuery);
  const phone = useMedia("(max-width: 760px)");
  const box = useRef<HTMLDivElement>(null);
  const focus = useRef<string>(undefined);

  const change = (next: Partial<Prefs>) =>
    setPrefs((old) => ({ ...old, ...next }));
  useEffect(() => {
    try {
      localStorage.setItem(STORE, JSON.stringify(prefs));
    } catch {
      /* kept for this visit only */
    }
  }, [prefs]);

  // After a panel opens or closes, or a call is chosen by a key, focus goes to
  // something that is on screen.
  useEffect(() => {
    if (!focus.current) return;
    box.current?.querySelector<HTMLElement>(focus.current)?.focus();
    focus.current = undefined;
  });

  const run = data.data?.run;
  const calls = (run?.calls ?? []).filter(
    (call) =>
      (view !== "refused" || call.refused) &&
      `${call.name} ${call.route} ${statusText(call)}`
        .toLowerCase()
        .includes(phone ? "" : filter.toLowerCase()),
  );
  const call =
    calls.find((item) => item.id === selected) ??
    calls[0] ??
    run?.calls.find((item) => item.id === selected) ??
    run?.calls[0];
  const listing = view === "calls" || view === "refused";
  const detailsOpen = prefs.details && listing && Boolean(call);
  const onCall = `[data-call="${call?.id}"]`;

  const toggleSide = () => {
    focus.current = '[data-focus="side"]';
    change({ side: !prefs.side });
  };
  const showDetails = (open: boolean) => {
    focus.current = open ? '[data-focus="close"]' : onCall;
    change({ details: open });
  };
  const step = (by: -1 | 1) => {
    const at = calls.findIndex((item) => item.id === call?.id);
    const next = calls[at + by];
    if (!next) return;
    focus.current = `[data-call="${next.id}"]`;
    setSelected(next.id);
  };

  const act = useRef<(event: KeyboardEvent) => void>(() => {});
  act.current = (event) => {
    const target = event.target as HTMLElement;
    const action = keyAction(event, {
      overlay,
      detailsOpen,
      onCall: target === document.body || target.hasAttribute("data-call"),
    });
    if (!action) return;
    event.preventDefault();
    if (action === "side") toggleSide();
    else if (action === "details") showDetails(!prefs.details);
    else if (action === "close") showDetails(false);
    else step(action === "next" ? 1 : -1);
  };
  useEffect(() => {
    const press = (event: KeyboardEvent) => act.current(event);
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, []);

  const choose = (next: View) => {
    setView(next);
    setHit(undefined);
    if (phone) change({ side: false, details: false });
  };

  const title = !data.data
    ? data.error
      ? "This run did not load"
      : "Loading the run"
    : !run
      ? "No runs yet"
      : listing
        ? run.title
        : undefined;
  useTitle(title ?? "Developer view");

  const counts: Partial<Record<View, number | string>> = run
    ? {
        calls: run.calls.length,
        refused: run.calls.filter((item) => item.refused).length,
        audit: run.rows.length,
        policy: "1.0.0",
        tools: Object.keys(TOOLS).length,
      }
    : {};

  let main: React.ReactNode;
  if (!data.data)
    main = data.error ? (
      <>
        <Heading
          title="This run did not load"
          lead="The server did not answer. Nothing in the run has changed."
        />
        <Button size="app" className="mt-5" onClick={data.reload}>
          Try again
        </Button>
      </>
    ) : (
      <>
        <h1 tabIndex={-1} className="text-title font-semibold">
          Loading the run
        </h1>
        <p role="status" className="mt-1 text-head leading-normal">
          Reading its calls.
        </p>
        <div aria-hidden="true" className="mt-5 rounded-xl border bg-card">
          {[30, 44, 36, 52, 28, 40, 48, 34].map((width) => (
            <div key={width} className="flex h-12 items-center gap-4 px-4">
              <span className="h-3.5 w-12 rounded-sm bg-border" />
              <span
                className="h-3.5 rounded-sm bg-border"
                style={{ width: `${width}%` }}
              />
              <span className="ml-auto h-3.5 w-20 rounded-sm bg-border" />
            </div>
          ))}
        </div>
      </>
    );
  else if (view === "tools") main = <Tools />;
  else if (view === "results") main = <Results />;
  else if (!run)
    main = (
      <>
        <Heading
          title="No runs yet"
          lead="A run shows here as soon as an AI agent asks for something."
        />
        <Button size="app" className="mt-5" asChild>
          <a href="#/visits">
            Book a visit as {names[session.who() ?? "meera"]}
          </a>
        </Button>
      </>
    );
  else if (view === "receipt") main = <Receipt run={run} />;
  else if (view === "audit") main = <Audit run={run} />;
  else if (view === "policy")
    main = (
      <Policy
        {...(call?.policy ?? { file: "", text: "" })}
        hit={hit}
        back={
          hit && call
            ? { label: `Back to ${call.name}`, go: () => choose("calls") }
            : undefined
        }
      />
    );
  else {
    const refused = run.calls.filter((item) => item.refused).length;
    const note = run.sample && "Sample run. IDs and times are made up.";
    // A phone opens the details by a tap on the call.
    const show = !phone && !detailsOpen && (
      <Button
        size="app"
        variant="outline"
        className="ml-auto"
        onClick={() => showDetails(true)}
      >
        <PanelRight aria-hidden="true" />
        Show details
      </Button>
    );
    main = (
      <>
        {!phone && note && (
          <p className="mb-2 text-frame font-medium text-muted-foreground">
            {note}
          </p>
        )}
        <Heading title={run.title} lead={run.lead} />
        {phone && note && (
          <p className="mt-2 text-frame text-muted-foreground">{note}</p>
        )}
        <div className="mt-6 mb-4 flex flex-wrap items-center gap-2 min-[761px]:mt-4 min-[761px]:mb-3">
          {!phone && (
            <Input
              type="search"
              aria-label="Filter calls"
              placeholder="Filter calls"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              className="max-w-80 min-w-40 flex-1"
            />
          )}
          {(
            [
              ["calls", `All ${run.calls.length}`],
              ["refused", `Refused ${refused}`],
            ] as const
          ).map(([key, label]) => (
            <Button
              key={key}
              size="app"
              variant="outline"
              aria-pressed={view === key}
              className={cn(view === key && "border-foreground bg-muted")}
              onClick={() => setView(key)}
            >
              {label}
            </Button>
          ))}
          {show}
        </div>
        <Diagram
          run={run}
          calls={calls}
          selected={phone ? selected : call?.id}
          onSelect={(next) => {
            setSelected(next);
            if (!prefs.details) showDetails(true);
          }}
        />
        <p className="mt-3 text-frame text-muted-foreground max-[760px]:hidden">
          {(
            [
              ["Ctrl B", "side panel"],
              ["Ctrl I", "details"],
              ["↑ ↓", "next call"],
            ] as const
          ).map(([key, what]) => (
            <span key={key} className="mr-4 inline-block">
              <kbd className="rounded-sm border bg-card px-1.5 font-mono text-foreground">
                {key}
              </kbd>{" "}
              {what}
            </span>
          ))}
          {!run.sample &&
            "The gateway records references, states and claim names, never a value."}
        </p>
      </>
    );
  }

  const handle = (side: "side" | "details") => {
    const width = side === "side" ? prefs.sideWidth : prefs.detailsWidth;
    const set = (value: number) =>
      change(
        side === "side"
          ? { sideWidth: clamp(value, LIMITS.side) }
          : { detailsWidth: clamp(value, LIMITS.details) },
      );
    return (
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={
          side === "side" ? "Width of the side panel" : "Width of the details"
        }
        aria-valuemin={LIMITS[side][0]}
        aria-valuemax={LIMITS[side][1]}
        aria-valuenow={width}
        className={cn(
          "absolute inset-y-0 z-20 w-2 cursor-col-resize touch-none hover:bg-input focus-visible:bg-input max-[760px]:hidden",
          side === "side"
            ? "left-[calc(var(--sw)-4px)]"
            : "right-[calc(var(--dw)-4px)] max-[1180px]:hidden",
        )}
        onPointerDown={(event) => {
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const edges = box.current!.getBoundingClientRect();
          set(
            side === "side"
              ? event.clientX - edges.left
              : edges.right - event.clientX,
          );
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const right = event.key === "ArrowRight" ? 20 : -20;
          set(width + (side === "side" ? right : -right));
        }}
      />
    );
  };

  return (
    <div
      ref={box}
      style={
        {
          "--sw": prefs.side ? `${prefs.sideWidth}px` : "56px",
          "--dw": `${prefs.detailsWidth}px`,
        } as React.CSSProperties
      }
      className={cn(
        "relative min-[761px]:grid min-[761px]:h-[calc(100dvh-95px)] min-[761px]:min-h-120 min-[761px]:grid-cols-[var(--sw)_minmax(0,1fr)]",
        detailsOpen &&
          "min-[1181px]:grid-cols-[var(--sw)_minmax(0,1fr)_var(--dw)]",
      )}
    >
      <div
        className={cn(
          "overflow-y-auto border-r max-[760px]:fixed max-[760px]:inset-0 max-[760px]:z-40 max-[760px]:bg-background",
          !prefs.side && "max-[760px]:hidden",
        )}
      >
        <Side
          open={prefs.side}
          view={view}
          counts={counts}
          runs={data.data?.runs ?? []}
          failed={!data.data && Boolean(data.error)}
          current={data.data?.current}
          onView={choose}
          onToggle={toggleSide}
        />
      </div>
      {prefs.side && handle("side")}
      <div className="min-w-0 overflow-y-auto px-4 pt-3 pb-8 min-[761px]:p-6">
        {phone && (
          <button
            type="button"
            className="mb-4 flex min-h-11 cursor-pointer items-center gap-2 text-frame font-medium text-muted-foreground"
            aria-expanded={prefs.side}
            onClick={toggleSide}
          >
            <PanelLeft aria-hidden="true" className="size-4.5" />
            Explorer
          </button>
        )}
        {main}
      </div>
      {detailsOpen && run && call && (
        <>
          {handle("details")}
          <aside
            aria-label="Details of the call"
            className="overflow-y-auto border-l bg-card max-[1180px]:fixed max-[1180px]:inset-y-0 max-[1180px]:right-0 max-[1180px]:z-30 max-[1180px]:w-105 max-[1180px]:max-w-full max-[760px]:w-full max-[760px]:border-l-0"
          >
            <Details
              run={run}
              call={call}
              first={calls[0]?.id === call.id}
              last={calls.at(-1)?.id === call.id}
              onStep={step}
              onClose={() => showDetails(false)}
              onPolicy={(lines) => {
                setSelected(call.id);
                setHit(lines);
                setView("policy");
              }}
            />
          </aside>
        </>
      )}
    </div>
  );
}
