// Apart from the client so the page can start without downloading it.

import type { Phase, Visit } from "@/story";

export type Probe = "extra_claim" | "second_booking";

export interface Snapshot {
  step: number;
  phase: Phase;
  busy: boolean;
  notice: string | null; // a code she can fix where she is
  error: string | null; // the code that ended the run
  slots: string[];
  // Read from the grant itself, not from what the agent reports.
  permission: { uses: number; minutes: number } | null;
  // The booking approval left and no definite answer came back.
  outcomeUnknown: boolean;
  visit: Visit | null;
  probes: Partial<Record<Probe, { status: number; code: string | null }>>;
}

export const initialSnapshot: Snapshot = {
  step: -1,
  phase: "locked",
  busy: false,
  notice: null,
  error: null,
  slots: [],
  permission: null,
  outcomeUnknown: false,
  visit: null,
  probes: {},
};
