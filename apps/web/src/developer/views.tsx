// The other views of a run and of the project.
import { Fragment, useEffect, useState } from "react";
import { CircleCheck, CircleX } from "lucide-react";

import { cn } from "@/lib/utils";
import { HELD_OUT, RESULTS, RESULTS_DATE } from "@/trace-data";

import { Code } from "./details";
import { changeRow, checkRows, TOOL_OF, TOOLS, type Run } from "./model";

export function Heading({ title, lead }: { title: string; lead: string }) {
  return (
    <>
      <h1 tabIndex={-1} className="text-title font-semibold text-balance">
        {title}
      </h1>
      <p className="mt-2 text-head leading-normal min-[761px]:mt-1">{lead}</p>
    </>
  );
}

const view = "mt-6 max-w-3xl text-frame min-[761px]:mt-5";
const cell = "border-t py-3 pr-3 align-top [overflow-wrap:anywhere]";

export function Receipt({ run }: { run: Run }) {
  return (
    <>
      <Heading
        title="Receipt"
        lead="What the hospital signed. No personal detail is in it."
      />
      <div className={cn(view, "flex flex-col gap-4")}>
        {run.receipts.map((receipt, i) => (
          <div key={i} className="flex flex-col gap-2">
            {receipt.header && <Code value={receipt.header} />}
            <Code value={receipt.claims} />
          </div>
        ))}
        {!run.receipts.length && <p>This run has no receipt yet.</p>}
      </div>
    </>
  );
}

/** A long name breaks after "_" and not inside a word. */
const Name = ({ children }: { children: string }) =>
  children.split("_").map((part, i) => (
    <Fragment key={i}>
      {i > 0 && (
        <>
          _<wbr />
        </>
      )}
      {part}
    </Fragment>
  ));

const short = (hash: string) => `${hash.slice(0, 8)}…${hash.slice(-6)}`;

export function Audit({ run }: { run: Run }) {
  const [altered, setAltered] = useState(false);
  const [result, setResult] = useState<{ total: number; changed: number[] }>();
  // Web Crypto only exists on https and localhost.
  const available = globalThis.crypto?.subtle !== undefined;
  const rows = altered ? changeRow(run.rows, 8) : run.rows;

  useEffect(() => {
    if (!available) return;
    let gone = false;
    void checkRows(rows).then((next) => gone || setResult(next));
    return () => {
      gone = true;
    };
  }, [run.rows, altered, available]);

  const bad = result?.changed ?? [];
  return (
    <>
      <Heading
        title="Audit chain"
        lead="Each row includes the hash of the row before it, so a changed row shows."
      />
      <div className={view}>
        {!available ? (
          <p>Open this page on localhost or https to check the rows.</p>
        ) : !run.rows.length ? (
          <p>This run has no audit rows yet.</p>
        ) : (
          <>
            <div
              role="status"
              className={cn("flex gap-3", bad.length > 0 && "text-destructive")}
            >
              {bad.length ? (
                <CircleX aria-hidden="true" className="size-5 shrink-0" />
              ) : (
                <CircleCheck aria-hidden="true" className="size-5 shrink-0" />
              )}
              <p>
                {result ? (
                  <>
                    <strong className="font-medium">
                      {result.total - bad.length} of {result.total} rows match.
                    </strong>{" "}
                    {bad.length
                      ? `Row ${bad.join(", ")} was changed after it was written.`
                      : "Checked in your browser."}
                  </>
                ) : (
                  "Checking the rows."
                )}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setAltered(!altered)}
              className="mt-2 min-h-11 cursor-pointer underline underline-offset-4"
            >
              {altered ? "Undo" : "Change a row"}
            </button>
            <table className="mt-2 w-full text-left">
              <thead>
                <tr>
                  {["Row", "Event", "Before", "This row"].map((name) => (
                    <th
                      key={name}
                      scope="col"
                      className="py-2 pr-3 font-medium"
                    >
                      {name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="font-mono">
                {rows.map((row) => (
                  <tr
                    key={row.chain_seq}
                    className={cn(
                      bad.includes(row.chain_seq) && "text-destructive",
                    )}
                  >
                    <td className={cell}>{row.chain_seq}</td>
                    <td className={cell}>
                      <Name>{row.event_type}</Name>
                      {bad.includes(row.chain_seq) && (
                        <strong className="block font-medium">Changed</strong>
                      )}
                    </td>
                    <td className={cell}>{short(row.prev_sha256)}</td>
                    <td className={cell}>{short(row.row_sha256)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </>
  );
}

export function Policy({
  file,
  text,
  hit,
  back,
}: {
  file: string;
  text: string;
  hit?: [number, number];
  back?: { label: string; go: () => void };
}) {
  useEffect(() => {
    document.querySelector("[data-hit]")?.scrollIntoView({ block: "nearest" });
  }, [hit]);
  return (
    <>
      {back && (
        <button
          type="button"
          onClick={back.go}
          className="mb-2 min-h-11 cursor-pointer text-body underline underline-offset-4"
        >
          {back.label}
        </button>
      )}
      <Heading
        title="Policy"
        lead="The reviewed rules this run had to follow."
      />
      <div className={view}>
        <p className="mb-3 font-mono [overflow-wrap:anywhere]">{file}</p>
        <pre className="rounded-md border bg-card py-3 pr-3 font-mono whitespace-pre-wrap">
          {text.split("\n").map((line, i) => {
            const used = hit && i + 1 >= hit[0] && i + 1 <= hit[1];
            return (
              <span
                key={i}
                data-hit={used || undefined}
                className={cn(
                  "grid grid-cols-[44px_minmax(0,1fr)]",
                  used && "bg-muted font-medium",
                )}
              >
                <span
                  aria-hidden="true"
                  className="pr-3 text-right text-muted-foreground select-none"
                >
                  {i + 1}
                </span>
                <span>
                  {used && <span className="sr-only">Used: </span>}
                  {line || " "}
                </span>
              </span>
            );
          })}
        </pre>
      </div>
    </>
  );
}

export function Tools() {
  const here = (tool: string) =>
    Object.keys(TOOL_OF).find((name) => TOOL_OF[name] === tool);
  return (
    <>
      <Heading
        title="MCP tools"
        lead="What an AI agent can call. None of them returns a person’s details."
      />
      <table className={cn(view, "w-full text-left")}>
        <thead>
          <tr>
            {["Tool", "What it does", "Name in the calls"].map((name, i) => (
              <th
                key={name}
                scope="col"
                className={cn(
                  "py-2 pr-3 font-medium",
                  i === 2 && "max-[760px]:hidden",
                )}
              >
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Object.entries(TOOLS).map(([tool, does]) => (
            <tr key={tool}>
              <th
                scope="row"
                className={cn(
                  cell,
                  "font-mono font-normal min-[761px]:whitespace-nowrap",
                )}
              >
                <Name>{tool}</Name>
              </th>
              <td className={cell}>
                {does}
                {here(tool) && (
                  <span className="mt-1 block text-muted-foreground min-[761px]:hidden">
                    In the calls:{" "}
                    <span className="font-mono">
                      <Name>{here(tool)!}</Name>
                    </span>
                  </span>
                )}
              </td>
              <td
                className={cn(
                  cell,
                  "max-[760px]:hidden",
                  here(tool) && "font-mono",
                )}
              >
                {here(tool) ?? "The same"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function Results() {
  const number = "border-t py-3 pl-3 text-right align-top tabular-nums";
  return (
    <>
      <Heading
        title="Measured results"
        lead={`Run on ${RESULTS_DATE}. One laptop, scripted model, synthetic data.`}
      />
      <div className={view}>
        <table className="w-full">
          <thead>
            <tr>
              <th scope="col" className="pb-2 text-left font-medium">
                Measure
              </th>
              <th scope="col" className="pb-2 pl-3 text-right font-medium">
                Ordinary AI agent
              </th>
              <th scope="col" className="pb-2 pl-3 text-right font-medium">
                SvaGrant
              </th>
            </tr>
          </thead>
          <tbody>
            {RESULTS.map(([measure, ordinary, svagrant]) => (
              <tr key={measure}>
                <th
                  scope="row"
                  className="border-t py-3 text-left align-top font-normal"
                >
                  {measure}
                </th>
                <td className={number}>{ordinary}</td>
                <td className={cn(number, "font-medium")}>{svagrant}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-4 font-medium">{HELD_OUT}.</p>
        <p className="mt-2 text-muted-foreground">
          The ordinary AI agent is one common design, not every AI agent: it
          holds a broad token and sees the whole identity record. SvaGrant’s
          time includes no model time or network. Source: evaluation/REPORT.md.
        </p>
      </div>
    </>
  );
}
