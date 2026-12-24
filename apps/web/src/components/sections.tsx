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
    text: "The agent adds the identity number to its request.",
    code: "VALIDATION_ERROR, 422",
  },
  { text: "The agent tries to book a second time.", code: "GRANT_CONSUMED" },
  { text: "Another adult approves for Meera.", code: "SUBJECT_MISMATCH" },
];

// Claim names and values of the verification receipt (ADR-021, ADR-034).
const receipt = [
  ["iss", "demo-hospital"],
  ["aud", "svagrant-gateway"],
  ["operation", "book_appointment"],
  ["policy_version", "1.0.0"],
  ["verification_method", "sd_jwt_demo"],
  ["assurance_level", "credential_demo"],
  ["result", "VERIFIED"],
  ["alg", "ES256"],
];

export function Limits() {
  return (
    <section id="limits" className="scroll-mt-14 border-b">
      <div className={section}>
        <h2 className="section-title">
          The agent can only do what you allowed.
        </h2>
        <div className="mt-6 grid gap-4 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <div className={panel}>
            <h3 className="text-base font-medium">Permission</h3>
            <p className="mt-2 text-sm">
              The agent may book one hospital visit.
            </p>
            <p className="font-mono text-[13px] text-muted-foreground">
              book_appointment
            </p>
            <dl className="mt-3 divide-y border-t text-sm">
              {permission.map(([term, value]) => (
                <div key={term} className="flex justify-between gap-2 py-2.5">
                  <dt className="text-muted-foreground">{term}</dt>
                  <dd className="font-medium">{value}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className={panel}>
            <h3 className="text-base font-medium">Refused</h3>
            <ul className="mt-3 divide-y border-t text-sm">
              {refusals.map((r) => (
                <li
                  key={r.code}
                  className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                >
                  <span>{r.text}</span>
                  <code className="shrink-0 font-mono text-[13px] text-muted-foreground">
                    {r.code}
                  </code>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* Receipt first in the DOM: the drawing sits at the bottom on phones
            and on the left from 768px. */}
        <div className="mt-4 flex flex-col overflow-hidden rounded-xl border bg-card md:flex-row-reverse">
          <div className="min-w-0 flex-1 p-5">
            <h3 className="text-base font-medium">
              The hospital signs what it checked.
            </h3>
            <p className="mt-1 text-sm text-muted-foreground">
              The receipt carries none of your details.
            </p>
            <dl className="mt-3 grid gap-x-8 text-[13px] text-muted-foreground lg:grid-cols-2">
              {receipt.map(([term, value]) => (
                <div
                  key={term}
                  className="flex flex-wrap justify-between gap-x-3 border-t py-2 font-mono [overflow-wrap:anywhere]"
                >
                  <dt>{term}</dt>
                  <dd>{value}</dd>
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
              loading="lazy"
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
          <h2 className="section-title">Bring your own agent.</h2>
          <p className="mt-4 max-w-md text-base">
            An MCP client can use SvaGrant through a local server with 13 tools.
            None of them returns a person's details.
          </p>
          <p className="mt-4 text-base text-muted-foreground">
            SD-JWT VC, ES256, holder binding, one-time challenges, MCP.
          </p>
          <a
            href="#/developer"
            className="mt-2 inline-flex min-h-11 items-center text-base underline hover:text-muted-foreground"
          >
            Open the developer view
          </a>
        </div>
        <ul className="mt-8 min-w-0 self-start divide-y rounded-xl border bg-card px-4 py-1 font-mono text-[13px] lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:mt-0 lg:mb-[72px]">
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
            alt="The agent, a robot drawn in dashed lines with its eyes closed, holding a sealed envelope."
            width={900}
            height={1327}
            loading="lazy"
            className="block h-[220px] w-auto shrink-0 lg:h-[260px]"
          />
          <p className="pb-6 text-base">
            <span className="block">It carries the envelope.</span>
            <span className="block">It can't open it.</span>
          </p>
        </div>
      </div>
    </section>
  );
}
