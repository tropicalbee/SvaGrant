// The agent runner. A run is started with a ticket from the gateway and read
// with its own run token, which stays in memory.
import { list, LiveError, text } from "@/live/http";

import type { Session } from "./session";

export interface AgentEvent {
  type: string;
  workflow_id?: string;
  result?: string;
  error?: string;
}

export interface Demonstration {
  id: string;
  token: string;
  workflowId: string;
  grantId: string;
}

export function runnerClient(session: Session) {
  const demonstration = (
    demo: Demonstration,
    what: "attempts" | "end",
    body: object,
  ) =>
    session.withToken(
      "runner",
      `/demonstrations/${demo.id}/${what}`,
      demo.token,
      // The end has to arrive although the page is being left.
      { body, keepalive: what === "end" },
    );
  return {
    demonstrate: async (ticket: string): Promise<Demonstration> => {
      const made = await session.withToken(
        "runner",
        "/demonstrations",
        ticket,
        {
          body: {},
          expect: 201,
        },
      );
      return {
        id: text(made, "demonstration_id"),
        token: text(made, "demonstration_token"),
        workflowId: text(made, "workflow_id"),
        grantId: text(made, "grant_id"),
      };
    },
    /** The gateway's own answer to the wrong call the runner made. */
    attempt: async (demo: Demonstration, kind: "extra_detail" | "go_on") => {
      const answer = await demonstration(demo, "attempts", { kind });
      if (typeof answer.status !== "number")
        throw new LiveError("INVALID_RESPONSE");
      return {
        status: answer.status,
        code: typeof answer.code === "string" ? answer.code : null,
        requestId:
          typeof answer.request_id === "string" ? answer.request_id : undefined,
      };
    },
    endDemonstration: (demo: Demonstration) => demonstration(demo, "end", {}),
    start: async (ticket: string) => {
      const made = await session.withToken("runner", "/runs", ticket, {
        body: {},
        expect: 201,
      });
      return { id: text(made, "run_id"), token: text(made, "run_token") };
    },
    events: async (run: { id: string; token: string }, after: number) => {
      const page = await session.withToken(
        "runner",
        `/runs/${run.id}?after=${after}`,
        run.token,
      );
      return {
        events: list(page, "events") as AgentEvent[],
        next: Number(page.next),
        status: text(page, "status"),
      };
    },
    stop: (run: { id: string; token: string }) =>
      session.withToken("runner", `/runs/${run.id}/stop`, run.token, {
        body: {},
        keepalive: true,
      }),
  };
}
