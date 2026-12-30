import { useEffect, useState } from "react";

import {
  AUDIT_ROWS,
  POLICY,
  POLICY_FILE,
  RECEIPT_CLAIMS,
  RECEIPT_HEADER,
  buildChain,
  verifyChain,
  type ChainResult,
  type ChainedRow,
} from "@/trace-data";

import { codeBlock, textButton } from "./inspector";

export const policyLineId = (line: number) => `policy-line-${line}`;

// The row that "Change a row" edits, and the value it is given.
const TAMPERED = "OPERATION_AUTHORIZED";
const TAMPERED_TO: ChainedRow["event_type"] = "OPERATION_DECLINED";

const short = (hash: string) => `${hash.slice(0, 8)}…${hash.slice(-6)}`;

function AuditChain() {
  const [stored, setStored] = useState<ChainedRow[]>([]);
  const [changed, setChanged] = useState(false);
  const [result, setResult] = useState<ChainResult>();
  // Web Crypto only exists on https and localhost.
  const available = globalThis.crypto?.subtle !== undefined;

  useEffect(() => {
    if (!available) return;
    let live = true;
    void buildChain(AUDIT_ROWS).then((chain) => {
      if (live) setStored(chain);
    });
    return () => {
      live = false;
    };
  }, [available]);

  useEffect(() => {
    if (!stored.length) return;
    let live = true;
    const rows = stored.map((row) =>
      changed && row.event_type === TAMPERED
        ? { ...row, event_type: TAMPERED_TO }
        : row,
    );
    void verifyChain(rows).then((next) => {
      if (live) setResult(next);
    });
    return () => {
      live = false;
    };
  }, [stored, changed]);

  const failedAt = result && !result.ok ? result.seq : undefined;

  return (
    <section aria-labelledby="chain-title" className="p-4 sm:p-5">
      <h3 id="chain-title" className="text-body font-medium">
        Audit chain
      </h3>
      <p className="mt-1 text-frame text-muted-foreground">
        Each row hashes the one before it. These hashes are computed in your
        browser from the sample rows (ADR-030). The last five are shown.
      </p>
      {!available ? (
        <p className="mt-3 text-frame">
          Open this page on localhost or https to compute the hashes.
        </p>
      ) : (
        <>
          <ol className="mt-3 divide-y border-y">
            {stored.slice(-5).map((row) => {
              const edited = changed && row.event_type === TAMPERED;
              return (
                <li
                  key={row.id}
                  className={`grid grid-cols-[2rem_minmax(0,1fr)] gap-x-2 py-2 font-mono text-frame md:grid-cols-[2rem_minmax(0,1fr)_11rem_11rem] ${
                    failedAt === row.chain_seq ? "bg-muted" : ""
                  }`}
                >
                  <span className="tabular-nums">{row.chain_seq}</span>
                  <span className="break-all">
                    {edited ? (
                      <>
                        <s>{row.event_type}</s> {TAMPERED_TO}
                      </>
                    ) : (
                      row.event_type
                    )}
                    {failedAt === row.chain_seq && (
                      <strong className="ml-2 text-destructive">
                        HASH_MISMATCH
                      </strong>
                    )}
                  </span>
                  <span className="col-start-2 text-muted-foreground md:col-start-auto">
                    prev {short(row.prev_sha256)}
                  </span>
                  <span className="col-start-2 md:col-start-auto">
                    row {short(row.row_sha256)}
                  </span>
                </li>
              );
            })}
          </ol>
          <p
            role="status"
            className={`mt-3 font-mono text-frame break-all ${
              result && !result.ok ? "text-destructive" : ""
            }`}
          >
            {!result
              ? "Checking"
              : result.ok
                ? `OK ${result.count} ${result.head}`
                : `FAIL ${result.seq} ${result.id} ${result.reason}`}
          </p>
          <button
            type="button"
            className={`${textButton} mt-1`}
            disabled={!stored.length}
            onClick={() => setChanged(!changed)}
          >
            {changed ? "Undo" : "Change a row"}
          </button>
        </>
      )}
    </section>
  );
}

export function Proof({
  lines,
  callName,
}: {
  lines: [number, number][];
  callName: string;
}) {
  const used = (line: number) =>
    lines.some(([first, last]) => line >= first && line <= last);
  return (
    <section aria-labelledby="proof-title" className="mt-12">
      <h2 id="proof-title" className="text-head font-medium">
        Proof
      </h2>
      <div className="mt-4 divide-y rounded-xl border bg-card">
        <div className="grid divide-y lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          <section
            aria-labelledby="receipt-title"
            className="min-w-0 p-4 sm:p-5"
          >
            <h3 id="receipt-title" className="text-body font-medium">
              Receipt
            </h3>
            <p className="mt-1 mb-3 text-frame text-muted-foreground">
              No personal detail is in here.
            </p>
            <pre className={codeBlock}>
              {JSON.stringify(RECEIPT_HEADER, null, 2)}
            </pre>
            <pre className={`${codeBlock} mt-2`}>
              {JSON.stringify(RECEIPT_CLAIMS, null, 2)}
            </pre>
          </section>
          <section
            aria-labelledby="policy-title"
            className="min-w-0 p-4 sm:p-5"
          >
            <h3 id="policy-title" className="text-body font-medium">
              Policy
            </h3>
            <p className="mt-1 font-mono text-frame break-all text-muted-foreground">
              {POLICY_FILE}
            </p>
            <p className="mt-1 mb-3 text-frame text-muted-foreground">
              {lines.length
                ? `Marked lines were used by ${callName}.`
                : `${callName} used no policy line.`}
            </p>
            <pre className={`${codeBlock} px-0`}>
              <code>
                {POLICY.split("\n").map((text, index) => (
                  <span
                    key={index}
                    id={policyLineId(index + 1)}
                    tabIndex={-1}
                    className={`grid scroll-mt-20 outline-none grid-cols-[2.5rem_minmax(0,1fr)] pr-3 ${
                      used(index + 1) ? "bg-muted font-semibold" : ""
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="pr-2 text-right text-muted-foreground select-none"
                    >
                      {index + 1}
                    </span>
                    <span>
                      {used(index + 1) && (
                        <span className="sr-only">Used: </span>
                      )}
                      {text}
                    </span>
                  </span>
                ))}
              </code>
            </pre>
          </section>
        </div>
        <AuditChain />
      </div>
    </section>
  );
}
