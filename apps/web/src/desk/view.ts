// What the desk screens say about what the hospital sent.
import { slotLong } from "@/booking/words";
import { shortDepartment } from "@/booking/words";

import { departmentName } from "./session";

export interface Waiting {
  ticket: string;
  department: string;
  slot: string;
  expires_at: string;
}
export interface Visit {
  visit_id: string;
  ticket: string | null;
  name: string | null;
  department: string;
  slot: string;
  status: "WAITING" | "CHECKED" | "BOOKED" | "REFUSED" | "CANCELLED";
  checked_with: "DIGITAL_ID" | "STAFF" | null;
}
export interface Counts {
  waiting: number;
  booked: number;
  refused: number;
}
export interface Desk {
  waiting: Waiting[];
  next: Visit | null;
  counts: Counts;
}

export const statusWord = {
  WAITING: "Waiting",
  CHECKED: "Checked",
  BOOKED: "Booked",
  REFUSED: "Refused",
  CANCELLED: "Cancelled",
};

export const department = (id: string) => shortDepartment(departmentName(id));

export function visitTitle(visit: Visit) {
  if (visit.name) return visit.name;
  // A ticket that waits is typed from the person's phone, never read off here.
  if (visit.status === "WAITING") return "Waiting at the desk";
  if (visit.ticket) return `Ticket ${visit.ticket}`;
  return visit.status === "REFUSED" && visit.checked_with === null
    ? "Digital ID not accepted"
    : "No name stored";
}

export function visitLine(visit: Visit) {
  const what = `${department(visit.department)}, ${slotLong(visit.slot)}`;
  return visit.name ? what : `No name stored. ${what}`;
}

export function countsLine(counts: Counts) {
  const parts = (["waiting", "booked", "refused"] as const)
    .filter((key) => counts[key])
    .map((key) => `${counts[key]} ${key}`);
  return parts.length ? `${parts.join(", ")}.` : "No visits yet.";
}

export type HomeView =
  { kind: "ticket"; ticket: Waiting } | { kind: "which" | "none" };

/**
 * Which question the desk asks. Only the typed ticket opens a waiting person's
 * card. It stays, and so does a field that is being typed in, whatever arrives
 * meanwhile.
 */
export function homeView(
  waiting: Waiting[],
  pinned: Waiting | undefined,
  typing: boolean,
): HomeView {
  if (pinned) return { kind: "ticket", ticket: pinned };
  return { kind: typing || waiting.length ? "which" : "none" };
}
