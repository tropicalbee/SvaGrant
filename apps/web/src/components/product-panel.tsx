import { useRef } from "react";
import { Check, RotateCcw } from "lucide-react";
import { useInView } from "motion/react";

import { AgentStream } from "@/components/agent-stream";
import { ConsentPanel } from "@/components/consent-panel";
import { FlowMap } from "@/components/flow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useDemo } from "@/live/use-demo";
import type { Phase } from "@/story";

const status: Record<Phase, string> = {
  locked: "Ready",
  ready: "Ready",
  streaming: "Running",
  permission: "Waiting for you",
  form: "Waiting for you",
  reauth: "Waiting for you",
  failed: "Stopped",
  unpermitted: "Not booked",
  waiting: "Waiting for you",
  verifying: "Verifying",
  confirm: "Waiting for you",
  booking: "Booking",
  done: "Booked",
  declined: "Stopped",
  unconfirmed: "Not booked",
};

export function ProductPanel() {
  const panel = useRef<HTMLDivElement>(null);
  const seen = useInView(panel, { once: true, amount: 0.15 });
  const demo = useDemo(seen);

  return (
    <section id="demo" className="scroll-mt-14 border-b">
      <div className="wrap py-12 lg:py-[72px]">
        <h2 className="section-title">One request, start to finish.</h2>
        <div
          ref={panel}
          className="mt-6 overflow-hidden rounded-xl border bg-card lg:mt-8"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2 text-frame lg:py-3">
            <span>
              <span className="text-muted-foreground max-sm:hidden">
                Workflows /{" "}
              </span>
              <span className="font-medium">Book an appointment</span>
            </span>
            <Badge
              variant={demo.phase === "done" ? "default" : "secondary"}
              className="h-6 text-frame font-normal"
            >
              {demo.phase === "done" && <Check aria-hidden="true" />}
              {demo.step < 0 && demo.phase !== "failed"
                ? "Ready"
                : status[demo.phase]}
            </Badge>
            {demo.mode !== "checking" && (
              <Badge variant="outline" className="h-6 text-frame font-normal">
                {demo.mode === "live" ? "Live" : "Scripted example"}
              </Badge>
            )}
            {!demo.outcomeUnknown && (
              <Button
                variant="ghost"
                className="ml-auto h-11 text-muted-foreground lg:h-9"
                onClick={demo.replay}
              >
                <RotateCcw aria-hidden="true" /> Replay
              </Button>
            )}
          </div>

          {/* DOM order is the phone order: consent, activity, flow. */}
          <div className="grid lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,1fr)]">
            <div className="min-w-0 border-b lg:order-3 lg:border-b-0">
              <ConsentPanel key={demo.run} demo={demo} />
            </div>
            <div className="flex min-w-0 flex-col border-b lg:order-1 lg:border-r lg:border-b-0">
              <h3 className="px-5 pt-5 text-body font-medium">
                Agent activity
              </h3>
              <div className="px-5 pt-2 pb-4">
                <AgentStream
                  stateOf={demo.stateOf}
                  waiting={demo.waiting}
                  failed={demo.phase === "failed"}
                />
              </div>
              {/* Announces the current step only, not the whole list. */}
              <p aria-live="polite" className="sr-only">
                {demo.announcement}
              </p>
            </div>
            <div className="flex min-w-0 flex-col bg-page p-5 lg:order-2 lg:border-r">
              <h3 className="text-body font-medium">Who talks to whom</h3>
              <div className="flex flex-1 items-center py-4">
                <FlowMap link={demo.link} run={demo.run} />
              </div>
              <p className="text-frame text-muted-foreground">
                Her details and her reason go straight to the hospital, never to
                the agent.
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
