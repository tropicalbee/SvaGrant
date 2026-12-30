import { cn } from "@/lib/utils";

// A one-item array is a private detail and gets the black mark.
type Text = (string | [string])[];

const places: { place: string; without: Text; withIt: Text }[] = [
  {
    place: "The chat",
    without: [
      "Book a ",
      ["heart check-up"],
      " for ",
      ["Meera Raman"],
      ", born ",
      ["12 May 1964"],
      ", ID ending ",
      ["0125"],
    ],
    withIt: ["Book a hospital visit for me"],
  },
  {
    place: "The AI company's logs",
    without: [
      ["heart check-up"],
      " ",
      ["Meera Raman"],
      " ",
      ["12 May 1964"],
      " ",
      ["0125"],
    ],
    withIt: ["Book a hospital visit for me"],
  },
  {
    place: "The AI agent's memory",
    without: [
      ["heart check-up"],
      " ",
      ["Meera Raman"],
      " ",
      ["12 May 1964"],
      " ",
      ["0125"],
    ],
    withIt: ["Visit booked, permission used"],
  },
  {
    place: "The hospital",
    without: [
      ["heart check-up"],
      " ",
      ["Meera Raman"],
      " ",
      ["12 May 1964"],
      " ",
      ["0125"],
    ],
    withIt: [
      ["Cardiology"],
      " ",
      ["heart check-up"],
      " ",
      ["Meera Raman"],
      " ",
      ["12 May 1964"],
    ],
  },
  {
    place: "What the AI agent may do",
    without: ["Anything her login can do"],
    withIt: ["Book once, within 15 minutes"],
  },
];

function Entry({ side, text }: { side: string; text: Text }) {
  return (
    <p className="text-body leading-8">
      <span className="block text-frame leading-6 text-muted-foreground md:sr-only">
        {side}
      </span>
      {text.map((part, i) =>
        typeof part === "string" ? (
          part
        ) : (
          <mark
            key={i}
            className="rounded-sm bg-tag box-decoration-clone px-1.5 py-1 text-tag-foreground"
          >
            {part[0]}
          </mark>
        ),
      )}
    </p>
  );
}

const row =
  "md:grid md:grid-cols-[150px_minmax(0,1.6fr)_minmax(0,1fr)] lg:grid-cols-[215px_minmax(0,1.6fr)_minmax(0,1fr)] md:items-stretch";
const withCell = "md:border-l md:bg-card md:px-6";

export function Why() {
  return (
    <section id="why" className="scroll-mt-14 border-b">
      <div className="wrap py-12 lg:py-[72px]">
        <h2 className="section-title max-w-[22ch]">
          Ask once, and your details end up everywhere
        </h2>
        <p className="mt-4 max-w-[60ch] text-body text-muted-foreground">
          Meera asks an AI agent to book a heart check-up. This is what each
          place can end up holding. The solid marks are her private details.
        </p>

        <div className="mt-8 border-y md:overflow-hidden md:rounded-xl md:border">
          <div
            aria-hidden="true"
            className={cn(row, "hidden border-b text-body font-medium")}
          >
            <span />
            <span className="py-3 pr-6">Without SvaGrant</span>
            <span className={cn(withCell, "py-3")}>With SvaGrant</span>
          </div>
          <div className="divide-y">
            {places.map(({ place, without, withIt }) => (
              <div key={place} className={cn(row, "py-4 md:py-0")}>
                <h3 className="text-body font-medium md:py-4 md:pr-4 md:pl-5">
                  {place}
                </h3>
                <div className="mt-1 md:mt-0 md:py-3 md:pr-6">
                  <Entry side="Without SvaGrant" text={without} />
                </div>
                <div className={cn(withCell, "mt-1 md:mt-0 md:py-3")}>
                  <Entry side="With SvaGrant" text={withIt} />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
