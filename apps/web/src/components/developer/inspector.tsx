import { LANE_NAMES, type Call } from "@/trace-data";

export const codeBlock =
  "rounded-lg border bg-background p-3 font-mono text-xs leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]";

export const textButton =
  "inline-flex min-h-11 items-center rounded-sm text-sm underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring";

export function Inspector({
  call,
  onShowLines,
}: {
  call: Call;
  onShowLines: (line: number) => void;
}) {
  return (
    <div className="space-y-4 p-4">
      <div>
        <h2 className="font-mono text-sm font-semibold break-all">
          {call.name}
        </h2>
        <p className="mt-1 text-[13px] text-muted-foreground">
          {LANE_NAMES[call.from]} to {LANE_NAMES[call.to]}
        </p>
        <p className="mt-1 font-mono text-xs break-all text-muted-foreground">
          {call.route}
        </p>
      </div>
      <div>
        <h3 className="mb-1.5 text-sm font-medium">Sent</h3>
        {call.sent ? (
          <pre className={codeBlock}>{JSON.stringify(call.sent, null, 2)}</pre>
        ) : (
          <p className="text-sm text-muted-foreground">No body.</p>
        )}
      </div>
      <div>
        <h3 className="mb-1.5 text-sm font-medium">
          Came back:{" "}
          <span className={call.refused ? "text-destructive" : undefined}>
            {call.status}
          </span>
        </h3>
        <pre className={codeBlock}>
          {JSON.stringify(call.received, null, 2)}
        </pre>
      </div>
      <div>
        <h3 className="mb-1 text-sm font-medium">Rule that decided it</h3>
        <p className="text-sm">{call.rule}</p>
        {call.lines?.map(([first, last]) => (
          <button
            key={first}
            type="button"
            className={`${textButton} mr-4`}
            onClick={() => onShowLines(first)}
          >
            {first === last
              ? `Policy line ${first}`
              : `Policy lines ${first} to ${last}`}
          </button>
        ))}
      </div>
      <div>
        <h3 className="mb-1 text-sm font-medium">Kept from the agent</h3>
        <ul className="list-disc pl-5 text-sm">
          {call.kept.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
      {call.audit && (
        <p className="font-mono text-xs break-all text-muted-foreground">
          Audit: {call.audit.join(", ")}
        </p>
      )}
      {call.refused && (
        <p className="text-[13px] text-muted-foreground">
          This refusal writes no audit event.
        </p>
      )}
      {call.note && (
        <p className="text-[13px] text-muted-foreground">{call.note}</p>
      )}
    </div>
  );
}
