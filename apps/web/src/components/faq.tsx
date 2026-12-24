import { Plus } from "lucide-react";

import meeraTara from "@/assets/meera-tara.webp";
import { Button } from "@/components/ui/button";

const faqs = [
  [
    "So what does it actually do?",
    "It lets an AI agent finish a job for you, like booking a hospital visit, while your details go straight from your wallet to the hospital. The agent never holds them.",
  ],
  [
    "Can the agent see your ID?",
    "No. It sees the state of the task, such as waiting or booked. If you type your ID number into a chat yourself, SvaGrant can't protect it.",
  ],
  [
    "What if someone tricks the agent?",
    "It can ask for the wrong thing, but it can't approve anything. SvaGrant checks each request against the hospital's policy and what you allowed, and refuses the rest.",
  ],
  [
    "Can you change your mind?",
    "Yes, until the booking starts. Take the permission back and the agent has to stop.",
  ],
  [
    "Is this connected to Aadhaar?",
    "No. SvaGrant is an independent project and uses made-up identities. It does not connect to UIDAI or the Aadhaar App.",
  ],
  [
    "Can I use it today?",
    "Not yet. It is a prototype: this page plays a scripted example unless its local backend is running. The services are built and tested with made-up data only.",
  ],
];

// The page ends here: the questions, the drawing and the last button.
export function Faq() {
  return (
    <section id="faq" className="scroll-mt-14 border-b">
      <div className="wrap grid gap-x-16 pt-12 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:pt-[72px]">
        <div>
          <h2 className="section-title">What Tara asked her mother first</h2>
          <p className="mt-4 max-w-[44ch] text-base text-muted-foreground">
            Six fair questions before anyone lets an agent near their identity.
          </p>
        </div>

        {/* One shared name keeps a single answer open, without script. */}
        <div className="mt-8 divide-y border-y lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:mt-0 lg:mb-[72px] lg:self-start">
          {faqs.map(([question, answer], i) => (
            <details key={question} name="faq" open={i === 0} className="group">
              <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 py-4 text-lg font-medium tracking-[-0.01em] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring lg:text-xl [&::-webkit-details-marker]:hidden">
                {question}
                <Plus
                  className="size-5 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-45"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
              </summary>
              <p className="max-w-[60ch] pb-5 text-base text-muted-foreground">
                {answer}
              </p>
            </details>
          ))}
        </div>

        {/* No bottom padding: the drawing is cropped on the section border. */}
        <div className="mt-8 flex flex-col items-start gap-8 self-end">
          <Button asChild size="lg" className="h-11">
            <a href="#demo">Try the demo</a>
          </Button>
          <img
            src={meeraTara}
            alt="Meera and her daughter Tara talking over coffee, a phone lying on the table between them."
            width={1200}
            height={741}
            loading="lazy"
            className="block h-auto w-full max-w-[440px]"
          />
        </div>
      </div>
    </section>
  );
}
