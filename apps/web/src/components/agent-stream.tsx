import { Check, X } from "lucide-react";

import { cn } from "@/lib/utils";
import { steps, type Step, type StepState, type Wording } from "@/story";

const stateText: Record<StepState, string> = {
  pending: "Not started",
  current: "In progress",
  done: "Done",
  stopped: "Stopped",
};

const fade = "transition-[opacity,visibility,color] duration-[250ms]";

// Every wording of a step shares one grid cell, so a row never changes height.
function Variants({
  step,
  shown,
  field,
}: {
  step: Step;
  shown: Wording;
  field: keyof Wording;
}) {
  return (
    <span className="grid">
      {[step, step.waiting, step.stopped].map(
        (wording, i) =>
          wording && (
            <span
              key={i}
              className={cn(
                "[grid-area:1/1]",
                fade,
                // No transition out, so two wordings never overlap.
                wording !== shown && "invisible opacity-0 transition-none",
              )}
            >
              {wording[field]}
            </span>
          ),
      )}
    </span>
  );
}

export function AgentStream({
  stateOf,
  waiting,
  failed,
}: {
  stateOf: (index: number) => StepState;
  waiting: boolean;
  failed: boolean;
}) {
  return (
    <ol className="flex flex-col">
      {steps.map((step, i) => {
        const state = stateOf(i);
        // A failed live run is not her "no": the step keeps its own words.
        const shown =
          (state === "stopped" && !failed
            ? step.stopped
            : state === "current" && waiting
              ? step.waiting
              : step) ?? step;
        return (
          <li
            key={step.simple}
            aria-current={state === "current" ? "step" : undefined}
            className="relative grid grid-cols-[20px_minmax(0,1fr)] gap-x-3 py-2"
          >
            {i < steps.length - 1 && (
              <span
                aria-hidden="true"
                className={cn(
                  "absolute top-[30px] -bottom-2.5 left-[9.5px] w-px transition-colors duration-[250ms]",
                  state === "done" ? "bg-foreground" : "bg-border",
                )}
              />
            )}
            <span
              aria-hidden="true"
              className={cn(
                "mt-0.5 flex size-5 items-center justify-center rounded-full border transition-colors duration-[250ms]",
                state === "current" && "border-2 border-foreground",
                state === "stopped" && "border-foreground",
                state === "done" &&
                  "border-foreground bg-foreground text-background",
              )}
            >
              {state === "done" && (
                <Check className="size-3" strokeWidth={2.5} />
              )}
              {state === "stopped" && (
                <X className="size-3" strokeWidth={2.5} />
              )}
            </span>
            <div
              className={cn(
                "min-w-0 [overflow-wrap:anywhere]",
                fade,
                state === "pending" && "text-muted-foreground",
              )}
            >
              <span className="sr-only">{stateText[state]}: </span>
              <p className="text-[15px] leading-[22px]">
                <Variants step={step} shown={shown} field="simple" />
              </p>
              <p className="mt-0.5 font-mono text-[13px] leading-5 text-muted-foreground">
                <Variants step={step} shown={shown} field="line" />
              </p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
