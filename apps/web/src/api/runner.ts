// The agent runner. A run is started with a ticket from the gateway and read
// with its own run token, which stays in memory.
import { list, text } from "@/live/http";

import type { Session } from "./session";

export interface AgentEvent {
  type: string;
  workflow_id?: string;
  result?: string;
  error?: string;
}

export function runnerClient(session: Session) {
  return {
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
