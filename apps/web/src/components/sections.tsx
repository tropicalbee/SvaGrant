import agent from "@/assets/agent.webp";
import hospitalDesk from "@/assets/hospital-desk.webp";
import { cn } from "@/lib/utils";

const section = "wrap py-12 lg:py-[72px]";
const panel = "min-w-0 rounded-xl border bg-card p-5";

const permission = [
  ["Uses", "0 of 1"],
  ["Lasts", "15 minutes"],
  ["Granted by", "Meera"],
];

const refusals = [
  {
    text: "The AI agent adds your ID number to its request.",
    why: "Refused: not allowed",
  },
  {
    text: "The AI agent tries to book a second time.",
    why: "Refused: already used",
  },
  {
    text: "Another adult tries to approve for Meera.",
    why: "Refused: wrong person",
  },
];

// What the verification receipt says (ADR-021, ADR-034, ADR-046), in words.
const receipt = [
  ["Checked by", "Demo Hospital"],
  ["For", "One visit booking"],
  ["Checked with", "A digital ID"],
  ["Result", "ID accepted"],
  ["Lasts", "15 minutes"],
  ["Signed by", "The hospital"],
];

export function Limits() {
  return (
    <section id="limits" className="scroll-mt-14 border-b">
      <div className={section}>
        <h2 className="section-title">
          The AI agent can only do what you allowed
        </h2>
        <div className="mt-6 grid gap-4 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <div className={panel}>
            <h3 className="text-body font-medium">Permission</h3>
            <p className="mt-2 text-frame">
              The AI agent may book one hospital visit.
            </p>
            <dl className="mt-3 divide-y border-t text-frame">
              {permission.map(([term, value]) => (
                <div key={term} className="flex justify-between gap-2 py-2.5">
                  <dt className="text-muted-foreground">{term}</dt>
                  <dd className="font-medium">{value}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className={panel}>
            <h3 className="text-body font-medium">Refused</h3>
            <ul className="mt-3 divide-y border-t text-frame">
              {refusals.map((r) => (
                <li
                  key={r.why}
                  className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                >
                  <span>{r.text}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {r.why}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* Receipt first in the DOM: the drawing sits at the bottom on phones
            and on the left from 768px. */}
        <div className="mt-4 flex flex-col overflow-hidden rounded-xl border bg-card md:flex-row-reverse">
          <div className="min-w-0 flex-1 p-5">
            <h3 className="text-body font-medium">
              The hospital signs what it checked
            </h3>
            <p className="mt-1 text-body text-muted-foreground">
              The receipt says that your ID was checked, by which hospital and
              when. It holds none of your details.
            </p>
            <dl className="mt-3 grid gap-x-8 text-frame text-muted-foreground lg:grid-cols-2">
              {receipt.map(([term, value]) => (
                <div
                  key={term}
                  className="flex flex-wrap justify-between gap-x-3 border-t py-2"
                >
                  <dt>{term}</dt>
                  <dd className="font-medium text-foreground">{value}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className="flex shrink-0 items-end max-md:mx-auto max-md:w-full max-md:max-w-[369px] max-md:border-x md:border-r">
            <img
              src={hospitalDesk}
              alt="A hospital clerk working at a computer behind the registration desk."
              width={1200}
              height={781}
              fetchPriority="low"
              className="block h-auto w-full md:h-[240px] md:w-auto"
            />
          </div>
        </div>
      </div>
    </section>
  );
}

const tools = [
  ["create_workflow", "workflow DRAFT"],
  ["request_delegation", "grant PROPOSED"],
  ["request_identity_verification", "consent PENDING"],
  ["get_workflow_status", "workflow state"],
  ["get_pending_actions", "actions a person must take"],
  ["execute_authorized_operation", "execution state"],
];

const toolRow =
  "flex flex-col py-2.5 [overflow-wrap:anywhere] sm:flex-row sm:justify-between sm:gap-4";

export function Developers() {
  return (
    <section id="developers" className="scroll-mt-14 border-b">
      {/* No bottom padding under the drawing: it is cut on the section
          border. DOM order is the phone order: text, tools, drawing. */}
      <div className="wrap grid gap-x-8 pt-12 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:grid-rows-[auto_1fr] lg:pt-[72px]">
        <div>
          <h2 className="section-title">Bring your own AI agent</h2>
          <p className="mt-4 max-w-md text-body">
            An MCP client can use SvaGrant through a local server with 14 tools.
            None of them returns a person's details.
          </p>
          <p className="mt-4 text-body text-muted-foreground">
            SD-JWT VC, ES256, holder binding, one-time challenges, MCP.
          </p>
          <a
            href="#/developer"
            className="mt-2 inline-flex min-h-11 items-center text-body underline hover:text-muted-foreground"
          >
            Open the developer view
          </a>
        </div>
        <ul className="mt-8 min-w-0 self-start divide-y rounded-xl border bg-card px-4 py-1 font-mono text-frame lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:mt-0 lg:mb-[72px]">
          {tools.map(([name, returns]) => (
            <li key={name} className={toolRow}>
              <span>{name}</span>
              <span className="text-muted-foreground">{returns}</span>
            </li>
          ))}
          <li className={cn(toolRow, "text-muted-foreground")}>
            <del>get_aadhaar_number</del>
            <span>does not exist</span>
          </li>
        </ul>
        <div className="mt-6 flex items-end gap-4 self-end lg:col-start-1 lg:row-start-2">
          <img
            src={agent}
            alt="The AI agent, a robot drawn in dashed lines with its eyes closed, holding a sealed envelope."
            width={900}
            height={1327}
            fetchPriority="low"
            className="block h-[220px] w-auto shrink-0 lg:h-[260px]"
          />
          <p className="pb-6 text-body">
            <span className="block">It carries the envelope.</span>
            <span className="block">It can't open it.</span>
          </p>
        </div>
      </div>
    </section>
  );
}
