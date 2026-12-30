// The hospital routes the citizen's page calls, each with its input token.
import { codeOf, list, text } from "@/live/http";

import type { Session } from "./session";

export interface Visit {
  department: string;
  slot: string;
  status: "ASKED" | "BOOKED" | "NOT_BOOKED" | "CANCELLED";
}

export function hospitalClient(session: Session) {
  const call = (path: string, token: string, body?: object) =>
    session.withToken("hospital", path, token, { body });
  return {
    slots: async (token: string) => {
      const answer = await call("/intents/slots", token);
      return {
        slots: list(answer, "slots").map(String),
        departments: list(answer, "departments") as {
          id: string;
          name: string;
        }[],
      };
    },
    send: (
      token: string,
      body: { department: string; slot: string; reason?: string },
    ) => call("/intents", token, body),
    // Nothing sent yet is an ordinary answer, not a failure.
    visit: async (token: string): Promise<Visit | null> => {
      try {
        const answer = await call("/visits/current", token);
        return {
          department: text(answer, "department"),
          slot: text(answer, "slot"),
          status: text(answer, "status") as Visit["status"],
        };
      } catch (error) {
        if (codeOf(error) === "NOT_FOUND") return null;
        throw error;
      }
    },
    // "" is no reason given; a failed read is thrown, never taken for that.
    reason: async (token: string) => {
      try {
        const answer = await call("/intents/current", token);
        return typeof answer.reason === "string" ? answer.reason : "";
      } catch (error) {
        if (codeOf(error) === "NOT_FOUND") return "";
        throw error;
      }
    },
  };
}
