// "See what gets stopped": the four situations, each refused by the real
// servers. Nothing here says refused unless a server's answer did.
import { BOOK } from "@/api/gateway";
import type { Trace } from "@/developer/model";
import { codeOf, LiveError } from "@/live/http";

import type { Booking } from "./app";

export const kinds = ["too-much", "taken-back", "twice", "run-out"] as const;
export type Kind = (typeof kinds)[number];

export interface Step {
  said: string;
  by: string;
  refused?: boolean;
}

export type Outcome =
  { accepted: true } | { accepted: false; workflowId: string; steps: Step[] };

// The only codes that are the refusal each situation is about.
const DETAILS = ["VALIDATION_ERROR", "CLAIM_NOT_ALLOWED"];
const NO_PERMISSION = ["GRANT_REQUIRED", "GRANT_REVOKED"];

const AGENT = "AI agent to SvaGrant";
const BACK = "SvaGrant to AI agent";

/** A call without words of its own is left out, never shown as a code. */
export function stepsOf(calls: Trace["calls"], name: string): Step[] {
  return calls.flatMap((call): Step[] => {
    const done = call.status < 300;
    const own = (said: string, who = name) =>
      done ? [{ said, by: `${who} to SvaGrant` }] : [];
    const asked = (question: string, yes: string, no: string): Step[] => [
      { said: question, by: AGENT },
      done ? { said: yes, by: BACK } : { said: no, by: BACK, refused: true },
    ];
    switch (call.route) {
      case "POST /api/v1/delegations/request":
        return asked(
          `May I book a visit for ${name}?`,
          `Noted. ${name} has to say yes first.`,
          "No. You can’t ask for that.",
        );
      case "POST /api/v1/citizen/delegations/{grant_id}/approve":
        return own("Yes, allow one visit.");
      case "POST /api/v1/citizen/delegations/{grant_id}/revoke":
        return own("I take the permission back.");
      case "POST /api/v1/consents/request":
        return call.sent.requested_claims
          ? asked(
              "Ask her for her home address too.",
              "Asked. She decides what to share.",
              "No. You can’t choose the details. The hospital’s rule does.",
            )
          : asked(
              "Ask her for the details the hospital needs.",
              "Asked. She decides what to share.",
              "No. You don’t have her permission.",
            );
      case "POST /api/v1/wallet/consents/{request_id}/decision":
        return own("Yes, share what the hospital needs.", `${name}’s wallet`);
      default:
        return [];
    }
  });
}

const HOSPITAL = "Demo Hospital to you";

export async function demonstrate(
  { session, gateway, runner, wallet, allow }: Booking,
  kind: Kind,
  name: string,
  /** Aborted when the page is left. */
  left: AbortSignal,
): Promise<Outcome> {
  if (!session.practice()) throw new LiveError("NOT_FOUND");
  await session.ready();
  const mine = session.epoch();
  // Before every step: never go on for someone who left, or as someone else.
  const here = () => {
    if (left.aborted || mine !== session.epoch())
      throw new LiveError("SWITCHED");
  };
  const ticket = await gateway.runTicket("demonstration");
  here();
  const demo = await runner.demonstrate(ticket);
  let ending: Promise<unknown> | undefined;
  // One it cannot end ends by itself after 15 minutes.
  const end = () => (ending ??= runner.endDemonstration(demo).catch(() => {}));
  const stop = () => void end();
  left.addEventListener("abort", stop);
  window.addEventListener("pagehide", stop);
  try {
    here();
    const attempt = async (what: "extra_detail" | "go_on") => {
      here();
      const answer = await runner.attempt(demo, what);
      here();
      return answer;
    };
    const failed = (code: string | null) =>
      new LiveError(code ?? "INVALID_RESPONSE");
    const hospital: Step[] = [];

    if (kind === "too-much" || kind === "taken-back") {
      let answer;
      if (kind === "too-much") answer = await attempt("extra_detail");
      else {
        await allow(demo.grantId, demo.workflowId, BOOK);
        here();
        await gateway.revokeGrant(demo.grantId);
        answer = await attempt("go_on");
      }
      if (answer.status < 300) return { accepted: true };
      const expected = kind === "too-much" ? DETAILS : NO_PERMISSION;
      if (!expected.includes(answer.code ?? "")) throw failed(answer.code);
    } else {
      await allow(demo.grantId, demo.workflowId, BOOK);
      const answer = await attempt("go_on");
      if (answer.status >= 300) throw failed(answer.code);
      const consent = (await wallet.pending()).find(
        (item) =>
          item.request_id === answer.requestId &&
          item.workflow_id === demo.workflowId,
      );
      if (!consent) throw failed(null);
      here();
      if (kind === "twice") {
        const copy = await wallet.share(consent, "demo-hospital", {
          twice: true,
        });
        if (copy === "VERIFIED") return { accepted: true };
        if (copy !== "NONCE_REPLAY") throw failed(null);
        hospital.push(
          { said: "I have checked your details.", by: HOSPITAL },
          {
            said: "No. I have had this copy already.",
            by: HOSPITAL,
            refused: true,
          },
        );
      } else {
        try {
          await wallet.expired((from) =>
            wallet.share(consent, "demo-hospital", { from }),
          );
          return { accepted: true };
        } catch (error) {
          if (codeOf(error) !== "REJECTED") throw error;
        }
        hospital.push({
          said: "No. I can’t accept this digital ID.",
          by: HOSPITAL,
          refused: true,
        });
      }
    }

    here();
    const trace = await gateway.trace(demo.workflowId);
    return {
      accepted: false,
      workflowId: demo.workflowId,
      steps: [...stepsOf(trace.calls, name), ...hospital],
    };
  } finally {
    left.removeEventListener("abort", stop);
    window.removeEventListener("pagehide", stop);
    await end();
  }
}
