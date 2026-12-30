// What the wallet says from the gateway's activity: who holds which detail, and
// what happened. Event names are svagrant_gateway/audit/events.py.
import type { Activity } from "@/api/gateway";

import { clock, day } from "./words";

// The six details of the credential, in the order the screen lists them.
export const details = [
  { id: "full_name", label: "Name", word: "name" },
  { id: "date_of_birth", label: "Date of birth", word: "date of birth" },
  { id: "identity_number", label: "ID number", word: "ID number" },
  { id: "residential_address", label: "Address", word: "address" },
  { id: "gender", label: "Gender", word: "gender" },
  { id: "residency_region", label: "Home state", word: "home state" },
];

const PASS_DESK = "demo-attendant";

export const verifier = (service: string | null) =>
  service === PASS_DESK ? "The pass desk" : "Demo Hospital";

/** The pass desk checks a name and an age, and keeps neither. */
export const passChecked = (activity: Activity[]) =>
  activity.some(
    (item) =>
      item.event_type === "VERIFICATION_SUCCEEDED" &&
      item.service_id === PASS_DESK,
  );

const list = (items: string[]) =>
  items.length < 2
    ? items.join("")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

// Said in the order of the list above: name first.
const place = (claim: string) => {
  const at = details.findIndex((item) => item.id === claim);
  return at < 0 ? details.length : at;
};

const words = (claims: string[]) =>
  list(
    [...claims]
      .sort((a, b) => place(a) - place(b))
      .map(
        (claim) =>
          details.find((item) => item.id === claim)?.word ??
          (claim === "age_over_18" ? "proof that you are 18 or older" : claim),
      ),
  );

/** Which service holds which detail. Only a passed check puts one there. */
export function holders(activity: Activity[]) {
  const held = new Map<string, Set<string>>();
  for (const item of activity) {
    if (item.event_type !== "VERIFICATION_SUCCEEDED") continue;
    if (item.service_id === PASS_DESK) continue;
    for (const claim of item.claim_categories) {
      const names = held.get(claim) ?? new Set<string>();
      names.add(verifier(item.service_id));
      held.set(claim, names);
    }
  }
  return held;
}

export function summary(activity: Activity[]) {
  const held = holders(activity);
  const count = details.filter((item) => held.has(item.id)).length;
  if (!count) return "No one has your details.";
  const who = new Set([...held.values()].flatMap((names) => [...names]));
  return `${list([...who])} ${who.size > 1 ? "have" : "has"} ${count} of your 6 details.`;
}

function sentence(item: Activity): string | null {
  const who = verifier(item.service_id);
  const what = words(item.claim_categories) || "details";
  const pass = item.service_id === PASS_DESK;
  switch (item.event_type) {
    case "CONSENT_APPROVED":
      return `You shared your ${what} with ${who}.`;
    case "CONSENT_REQUESTED":
      return `${who} asked for your ${what}.`;
    case "CONSENT_REJECTED":
      return `You did not share your ${what} with ${who}.`;
    // By a service or by the desk, so "ID" and not "digital ID".
    case "VERIFICATION_FAILED":
      return `${who} could not accept your ID.`;
    case "DELEGATION_APPROVED":
      return pass
        ? "You let the AI agent get one pass."
        : "You let the AI agent book one visit.";
    case "WORKFLOW_CREATED":
      return "You asked for a hospital visit.";
    case "VISIT_CANCELLED":
      return "You cancelled a visit.";
    case "WORKFLOW_CANCELLED":
      return "You stopped a visit.";
    case "OPERATION_AUTHORIZED":
      return pass
        ? "You said yes to the pass."
        : "You said yes to the booking.";
    // Not OPERATION_EXECUTED: the gateway records that for a refusal too.
    case "GRANT_CONSUMED":
      return pass ? `${who} made your pass.` : `${who} booked your visit.`;
    default:
      return null;
  }
}

// The gateway marks what "See what gets stopped" did, for the owner only.
const noted = (item: Activity, text: string) =>
  item.demonstration ? `${text} This was a demonstration.` : text;

const sameDay = (a: string, now: number) =>
  new Date(a).toDateString() === new Date(now).toDateString();

/** "Today, 2:08 pm" */
export const stamp = (at: string, now: number) =>
  `${sameDay(at, now) ? "Today" : day(at)}, ${clock(at)}`;

/** Newest first. */
export function entries(activity: Activity[]) {
  return [...activity]
    .sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at))
    .flatMap((item) => {
      const text = sentence(item);
      return text
        ? [{ at: item.occurred_at, text: noted(item, text), item }]
        : [];
    });
}

export function lastLine(activity: Activity[], now: number) {
  const [first] = entries(activity);
  if (!first) return "Nothing yet.";
  const at = `${sameDay(first.at, now) ? "Today" : day(first.at)} at ${clock(first.at)}`;
  if (first.item.event_type === "CONSENT_APPROVED") {
    const count = first.item.claim_categories.length;
    const said = `${at} you shared ${count} ${count === 1 ? "detail" : "details"}.`;
    return noted(first.item, said);
  }
  return `${at}: ${first.text}`;
}
