// "What happened so far": who said what, oldest first, with the part the AI
// agent cannot see set apart.
import { EyeOff } from "lucide-react";

import { booking, session } from "@/api/browser";
import type { Activity } from "@/api/gateway";
import { Page, Panel, PanelBody } from "@/components/app/page";
import { AgentMark } from "@/components/agent-mark";
import clerk from "@/assets/clerk-face.webp";
import meera from "@/assets/meera-face.webp";
import type { VisitData } from "@/booking/app";
import { asks } from "@/booking/state";
import { birth, shortDepartment, slotLong, when } from "@/booking/words";

import { Loaded } from "./parts";
import { useLoad } from "./use";

type Owner = Extract<VisitData, { owner: true }>;
type Line = {
  who: "you" | "agent" | "hospital" | "wallet";
  at: string;
  lines: string[];
};

const said: Record<Line["who"], string> = {
  you: "You",
  agent: "AI agent",
  hospital: "Demo Hospital",
  wallet: "Your wallet",
};

function Face({ who }: { who: Line["who"] }) {
  if (who === "agent") return <AgentMark size={36} />;
  return (
    <img
      src={who === "hospital" ? clerk : meera}
      alt=""
      className="size-9 rounded-full border bg-photo"
    />
  );
}

export function talk(items: { lines: Line[]; label?: string }) {
  return (
    <ol className="flex flex-col gap-5">
      {items.lines.map((line, i) => (
        <li
          key={i}
          className="grid grid-cols-[36px_minmax(0,1fr)] gap-x-4 gap-y-1"
        >
          <span className="row-span-2">
            <Face who={line.who} />
          </span>
          <p>
            <strong className="font-medium">{said[line.who]}</strong>{" "}
            <time className="ml-2 text-muted-foreground">
              {when(line.at, session.now())}
            </time>
          </p>
          <div className="flex flex-col gap-1">
            {line.lines.map((text) => (
              <p key={text}>{text}</p>
            ))}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Who said what, from what the server recorded. Her answers are hers. */
export function story(
  events: Activity[],
  visit: Owner["visit"],
  reason: string,
  claims: object,
) {
  const first = (type: string) =>
    events.find((item: Activity) => item.event_type === type);
  const open: Line[] = [];
  const hidden: Line[] = [];
  const add = (
    list: Line[],
    type: string,
    who: Line["who"],
    ...lines: string[]
  ) => {
    const found = first(type);
    if (found) list.push({ who, at: found.occurred_at, lines });
  };
  add(open, "WORKFLOW_CREATED", "you", "Book a hospital visit for me.");
  add(
    open,
    "DELEGATION_REQUESTED",
    "agent",
    "May I book one visit at Demo Hospital?",
  );
  add(open, "DELEGATION_APPROVED", "you", "Yes, allow one visit.");
  const asked = first("CONSENT_REQUESTED")?.occurred_at;
  const chose = first("DELEGATION_APPROVED")?.occurred_at;
  if (visit && chose) {
    hidden.push(
      { who: "hospital", at: chose, lines: ["What is the visit for?"] },
      {
        who: "you",
        at: asked ?? chose,
        lines: [
          `${shortDepartment(visit.name)}, ${slotLong(visit.slot)}.${reason ? ` ${reason}.` : ""}`,
        ],
      },
    );
  }
  add(
    hidden,
    "CONSENT_REQUESTED",
    "hospital",
    "Please share your name and date of birth.",
  );
  const { full_name: name, date_of_birth: born } = claims as {
    full_name?: string;
    date_of_birth?: string;
  };
  add(
    hidden,
    "CONSENT_APPROVED",
    "wallet",
    name && born ? `${name}, ${birth(born)}.` : "Your name and date of birth.",
  );
  const end: Line[] = [];
  add(end, "OPERATION_AUTHORIZED", "you", "Yes, book it.");
  // Only a booking that worked uses up the permission; a refused one does not.
  add(end, "GRANT_CONSUMED", "hospital", "Your visit is booked.");
  add(end, "VERIFICATION_FAILED", "hospital", "We could not accept your ID.");
  add(end, "VISIT_CANCELLED", "hospital", "You cancelled this visit.");
  return { open, hidden, end };
}

export const backTo = (screen: Owner["screen"]) =>
  asks(screen) ? "Back to the question" : "Back to your visit";

export function SoFar({ data }: { data: Owner }) {
  const id = data.workflow.workflow_id;
  const load = useLoad(
    async () => {
      const events = (await booking.gateway.activity())
        .filter((item) => item.workflow_id === id)
        .sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at));
      const visit = data.visit ?? null;
      // The story shows without it.
      const reason = visit ? await booking.reason(id).catch(() => "") : "";
      const claims = await booking.wallet.claims().catch(() => ({}));
      return { events, visit, reason, claims };
    },
    `so-far-${id}`,
    30_000,
  );
  return (
    <Loaded load={load} title="What happened so far" what="Loading your visit.">
      {({ events, visit, reason, claims }) => {
        const { open, hidden, end } = story(events, visit, reason, claims);
        return (
          <Page
            title="What happened so far"
            lead="The oldest is on top."
            back={{
              href: `#/visits/${id}`,
              label: backTo(data.screen),
            }}
          >
            <Panel>
              <PanelBody className="flex flex-col gap-5">
                {talk({ lines: open })}
                {hidden.length > 0 && (
                  <div className="-mx-3 rounded-lg bg-muted px-3 py-4">
                    <p className="mb-5 flex items-center gap-3 font-medium">
                      <EyeOff aria-hidden="true" className="size-4 shrink-0" />
                      The AI agent can’t see this part.
                    </p>
                    {talk({ lines: hidden })}
                  </div>
                )}
                {end.length > 0 && talk({ lines: end })}
              </PanelBody>
            </Panel>
          </Page>
        );
      }}
    </Loaded>
  );
}
