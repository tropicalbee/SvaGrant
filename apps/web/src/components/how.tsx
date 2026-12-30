import { ChevronRight } from "lucide-react";

import { FlowMap } from "@/components/flow";

const steps = [
  ["You allow one visit.", "The AI agent may book once, within 15 minutes."],
  ["You tell the hospital why.", "The AI agent can’t see your answer."],
  [
    "You share two details.",
    "Your wallet sends your name and date of birth straight to the hospital.",
  ],
  [
    "You say yes to the booking.",
    "The AI agent books it, and its permission is used up.",
  ],
];

const doors = [
  [
    "#/start",
    "Book a visit as Meera",
    "Answer the AI agent and choose what to share.",
  ],
  [
    "#/desk/practice",
    "Work at the hospital desk",
    "Register someone who has no digital ID.",
  ],
  [
    "#/developer",
    "Look behind the screens",
    "See every call the AI agent made. For developers.",
  ],
];

export function How() {
  return (
    <section id="how" className="scroll-mt-14 border-b">
      <div className="wrap py-12 lg:py-[72px]">
        <h2 className="section-title">One request, start to finish</h2>
        <div className="mt-6 grid grid-cols-[minmax(0,1fr)] overflow-hidden rounded-xl border bg-card sm:mt-8 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
          <ol className="grid auto-rows-fr divide-y px-4 py-1 sm:px-6 sm:py-2">
            {steps.map(([title, text]) => (
              <li key={title} className="flex flex-col justify-center py-5">
                <h3 className="text-head font-medium">{title}</h3>
                <p className="mt-1 text-muted-foreground">{text}</p>
              </li>
            ))}
          </ol>
          <div className="flex min-w-0 flex-col border-t bg-page px-4 py-5 sm:p-6 lg:border-t-0 lg:border-l">
            <h3 className="text-head font-medium">Who talks to whom</h3>
            <div className="flex flex-1 items-center py-4">
              <FlowMap link={null} run={0} />
            </div>
            <p className="text-muted-foreground">
              The details and the reason go straight to the hospital, never to
              the AI agent.
            </p>
          </div>
        </div>

        <h3 className="mt-10 text-head font-medium sm:mt-12">
          Try it yourself
        </h3>
        <p className="mt-1 text-muted-foreground">
          You get your own practice copy. Everyone in it is made up.
        </p>
        <ul className="mt-4 grid grid-cols-[minmax(0,1fr)] divide-y overflow-hidden rounded-xl border bg-card lg:grid-cols-3 lg:divide-x lg:divide-y-0">
          {doors.map(([href, title, text]) => (
            <li key={href}>
              <a
                href={href}
                className="grid h-full min-h-21 grid-cols-[minmax(0,1fr)_22px] gap-4 p-4 hover:bg-muted focus-visible:-outline-offset-2 sm:px-6 sm:py-5"
              >
                <span>
                  <span className="block text-head font-medium">{title}</span>
                  <span className="block text-muted-foreground">{text}</span>
                </span>
                <ChevronRight
                  aria-hidden="true"
                  className="size-5.5 self-center"
                />
              </a>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
