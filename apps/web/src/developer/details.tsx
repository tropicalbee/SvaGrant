// The chosen call: why it was answered so, what was sent and what came back.
import { useState } from "react";
import { ChevronDown, ChevronRight, ChevronUp, Copy, X } from "lucide-react";

import { statusText } from "./diagram";
import type { Run, RunCall } from "./model";
import { iconButton } from "./side";

export function Code({ value }: { value: object }) {
  const [copied, setCopied] = useState(false);
  const text = JSON.stringify(value, null, 2);
  return (
    <div className="relative">
      <pre className="rounded-md border bg-background p-3 pr-12 font-mono whitespace-pre-wrap [overflow-wrap:anywhere]">
        {text}
      </pre>
      <button
        type="button"
        className={`${iconButton} absolute top-0.5 right-0.5`}
        aria-label="Copy"
        title={copied ? "Copied" : "Copy"}
        onClick={() =>
          void navigator.clipboard.writeText(text).then(() => setCopied(true))
        }
      >
        <Copy aria-hidden="true" className="size-4" />
      </button>
      <span role="status" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </div>
  );
}

function Section({
  title,
  open = true,
  children,
}: {
  title: string;
  open?: boolean;
  children: React.ReactNode;
}) {
  return (
    <details open={open} className="group border-b">
      <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 px-5 text-body font-medium hover:bg-muted">
        <ChevronRight
          aria-hidden="true"
          className="size-4 group-open:rotate-90"
        />
        {title}
      </summary>
      <div className="flex flex-col gap-2 px-5 pb-4 max-[760px]:gap-3 max-[760px]:pb-6">
        {children}
      </div>
    </details>
  );
}

export function Details({
  run,
  call,
  first,
  last,
  onStep,
  onClose,
  onPolicy,
}: {
  run: Run;
  call: RunCall;
  first: boolean;
  last: boolean;
  onStep: (by: -1 | 1) => void;
  onClose: () => void;
  onPolicy: (lines: [number, number]) => void;
}) {
  return (
    <div className="text-frame">
      <div className="sticky top-0 z-10 flex items-center border-b bg-card py-1 pr-2 pl-5">
        <h2 className="min-w-0 flex-1 font-mono font-medium [overflow-wrap:anywhere]">
          {call.name}
        </h2>
        <button
          type="button"
          className={iconButton}
          aria-label="Previous call"
          disabled={first}
          onClick={() => onStep(-1)}
        >
          <ChevronUp aria-hidden="true" className="size-4.5" />
        </button>
        <button
          type="button"
          className={iconButton}
          aria-label="Next call"
          disabled={last}
          onClick={() => onStep(1)}
        >
          <ChevronDown aria-hidden="true" className="size-4.5" />
        </button>
        <button
          type="button"
          data-focus="close"
          className={iconButton}
          aria-label="Close the details"
          title="Close the details (Ctrl I)"
          onClick={onClose}
        >
          <X aria-hidden="true" className="size-4.5" />
        </button>
      </div>
      <div className="border-b px-5 py-3 text-muted-foreground max-[760px]:space-y-1 max-[760px]:py-4">
        <p>
          {run.names[call.from]} to {run.names[call.to]}
        </p>
        <p className="font-mono [overflow-wrap:anywhere]">{call.route}</p>
        {call.mcp && (
          <p>
            MCP tool:{" "}
            <span className="font-mono [overflow-wrap:anywhere]">
              {call.mcp}
            </span>
          </p>
        )}
      </div>
      <Section title="Why this answer">
        <p>{call.rule || "No rule is recorded for this route."}</p>
        {call.fix && (
          <p>
            <strong className="font-medium">What to change:</strong> {call.fix}
          </p>
        )}
        {call.lines.map(([from, to]) => (
          <button
            key={from}
            type="button"
            onClick={() => onPolicy([from, to])}
            className="min-h-11 cursor-pointer self-start underline underline-offset-4"
          >
            {from === to
              ? `See policy line ${from}`
              : `See policy lines ${from} to ${to}`}
          </button>
        ))}
        {run.sample && call.refused && (
          <p className="text-muted-foreground">
            This refusal writes no audit event.
          </p>
        )}
        {call.note && <p className="text-muted-foreground">{call.note}</p>}
      </Section>
      <Section title="Sent">
        {call.sent ? (
          <Code value={call.sent} />
        ) : (
          <p className="text-muted-foreground">Nothing in the body.</p>
        )}
      </Section>
      <Section title="Came back">
        <p
          className={
            call.refused
              ? "font-mono font-medium text-destructive"
              : "font-mono"
          }
        >
          {statusText(call)}
        </p>
        <Code value={call.received} />
      </Section>
      {call.kept && (
        <Section title="Kept from the AI agent" open={false}>
          <ul className="list-disc pl-5">
            {call.kept.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </Section>
      )}
      {call.audit && (
        <Section title="Audit events" open={false}>
          <p className="font-mono [overflow-wrap:anywhere]">
            {call.audit.join(", ")}
          </p>
        </Section>
      )}
    </div>
  );
}
