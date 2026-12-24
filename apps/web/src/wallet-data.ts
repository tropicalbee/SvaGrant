// Sample data and the one reducer behind Meera's wallet. Nothing here calls a
// backend. Event names are the gateway's (svagrant_gateway/audit/events.py).

export const DETAILS = [
  { id: "full_name", label: "Full name" },
  { id: "date_of_birth", label: "Date of birth" },
  { id: "identity_number", label: "Identity number" },
  { id: "address", label: "Address" },
  { id: "gender", label: "Gender" },
  { id: "region", label: "Region" },
] as const;

export type DetailId = (typeof DETAILS)[number]["id"];

// The sample clock: every new action happens "now".
const NOW = "2026-12-24T14:10";
const VERIFIER = "Demo Hospital";
const PEOPLE_LIMIT = 5;

export const REQUEST = {
  verifier: VERIFIER,
  fields: ["full_name", "date_of_birth"] as DetailId[],
  why: "To register you before your next visit.",
  // A consent never outlives the permission it was asked under.
  closesAt: "2026-12-24T14:22",
};

export const PERMISSIONS = {
  active: {
    text: "The agent may book one hospital visit",
    endsAt: "2026-12-24T14:22",
    used: 0,
    uses: 1,
  },
  past: { text: "Booked your visit this morning", used: 1, uses: 1 },
};

export type Person = "meera" | "tara";

export const PEOPLE: {
  id: Person;
  name: string;
  fullName: string;
  number: string;
}[] = [
  { id: "meera", name: "Meera", fullName: "Meera Raman", number: "0125" },
  { id: "tara", name: "Tara", fullName: "Tara Raman", number: "1239" },
];

export const placesLeft = PEOPLE_LIMIT - PEOPLE.length;

export type Entry = {
  id: number;
  at: string;
  text: string;
  // Absent for things the wallet does by itself, which the gateway never sees.
  event?: string;
  // The details that left the wallet with this entry.
  shared?: { to: string; fields: DetailId[] };
};

const list = (items: string[]) =>
  items.length < 2
    ? items.join("")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

export const detailNames = (fields: DetailId[]) =>
  list(
    DETAILS.filter((d) => fields.includes(d.id)).map((d) =>
      d.label.toLowerCase(),
    ),
  );

const asked = `${VERIFIER} asked for your ${detailNames(REQUEST.fields)}.`;
const allowed = `You allowed your ${detailNames(REQUEST.fields)}.`;
const checked = "The hospital checked them and signed a receipt.";
const declined = "You declined. Nothing was sent.";
const share = { to: VERIFIER, fields: REQUEST.fields };

// Newest first.
const seed: Omit<Entry, "id">[] = [
  { at: "2026-12-24T14:08", text: asked, event: "CONSENT_REQUESTED" },
  {
    at: "2026-12-24T14:07",
    text: "You let the agent book one hospital visit.",
    event: "DELEGATION_APPROVED",
  },
  {
    at: "2026-12-24T14:06",
    text: "The agent asked to book one hospital visit.",
    event: "DELEGATION_REQUESTED",
  },
  {
    at: "2026-12-24T14:01",
    text: "You invited Tara as your attendant.",
    event: "INVITATION_APPROVED",
  },
  {
    at: "2026-12-24T09:15",
    text: `${VERIFIER} booked your visit.`,
    event: "OPERATION_EXECUTED",
  },
  {
    at: "2026-12-24T09:14",
    text: "You confirmed the booking.",
    event: "OPERATION_AUTHORIZED",
  },
  { at: "2026-12-24T09:13", text: checked, event: "VERIFICATION_SUCCEEDED" },
  {
    at: "2026-12-24T09:12",
    text: allowed,
    event: "CONSENT_APPROVED",
    shared: share,
  },
  { at: "2026-12-24T09:11", text: asked, event: "CONSENT_REQUESTED" },
  { at: "2026-11-03T17:32", text: declined, event: "CONSENT_REJECTED" },
  { at: "2026-11-03T17:30", text: asked, event: "CONSENT_REQUESTED" },
];

export type Prompt = "unlock" | Person;

export type WalletState = {
  open: Person;
  locked: boolean;
  prompt: Prompt | null;
  request: "waiting" | "allowed" | "declined";
  grant: "active" | "asking" | "revoked";
  invitation: "open" | "accepted" | "declined";
  history: Entry[];
  showAll: boolean;
  // Read out politely after each action.
  said: string;
  // Where focus goes next; n changes on every move.
  focus: { id: string; n: number };
};

export const initialState: WalletState = {
  open: "meera",
  locked: false,
  prompt: null,
  request: "waiting",
  grant: "active",
  invitation: "open",
  history: seed.map((entry, i) => ({ ...entry, id: seed.length - i })),
  showAll: false,
  said: "",
  focus: { id: "", n: 0 },
};

export type Action =
  | { type: "lock" }
  | { type: "ask-password"; prompt: Prompt }
  | { type: "cancel-password" }
  | { type: "password" }
  | { type: "allow" }
  | { type: "decline" }
  | { type: "ask-take-back" }
  | { type: "keep" }
  | { type: "take-back" }
  | { type: "invitation"; answer: "accepted" | "declined" }
  | { type: "show-all" }
  | { type: "reset" };

export const triggerId = (prompt: Prompt) =>
  prompt === "unlock" ? "lock-switch" : `person-${prompt}`;

// entries are listed newest first.
const record = (history: Entry[], ...entries: Omit<Entry, "id" | "at">[]) => [
  ...entries.map((entry, i) => ({
    ...entry,
    at: NOW,
    id: history.length + entries.length - i,
  })),
  ...history,
];

function move(
  state: WalletState,
  patch: Partial<WalletState>,
  said: string,
  focus: string,
): WalletState {
  return {
    ...state,
    ...patch,
    said,
    focus: { id: focus, n: state.focus.n + 1 },
  };
}

export function walletReducer(state: WalletState, action: Action): WalletState {
  switch (action.type) {
    case "lock":
      return move(
        state,
        {
          locked: true,
          prompt: null,
          history: record(state.history, { text: "You locked sharing." }),
        },
        "Sharing is locked. Every request is refused.",
        "lock-switch",
      );
    case "ask-password":
      // The password field takes focus when it appears.
      return { ...state, prompt: action.prompt, said: "" };
    case "cancel-password":
      if (!state.prompt) return state;
      return move(
        { ...state, prompt: null },
        {},
        "Cancelled.",
        triggerId(state.prompt),
      );
    case "password":
      if (state.prompt === "unlock") {
        return move(
          state,
          {
            locked: false,
            prompt: null,
            history: record(state.history, { text: "You unlocked sharing." }),
          },
          "Sharing is unlocked.",
          "lock-switch",
        );
      }
      if (state.prompt === "tara") {
        return move(
          state,
          {
            open: "tara",
            prompt: null,
            grant: state.grant === "asking" ? "active" : state.grant,
            history: record(state.history, {
              text: "You handed the wallet to Tara. Your side locked.",
            }),
          },
          "Tara's wallet is open. Meera's side is locked.",
          "wallet-title",
        );
      }
      if (state.prompt === "meera") {
        return move(
          state,
          {
            open: "meera",
            prompt: null,
            history: record(state.history, { text: "You opened your side." }),
          },
          "Meera's wallet is open. Tara's side is locked.",
          "wallet-title",
        );
      }
      return state;
    case "allow":
      // The rule lives here, not only on the disabled button.
      if (
        state.locked ||
        state.grant === "revoked" ||
        state.request !== "waiting"
      )
        return state;
      return move(
        state,
        {
          request: "allowed",
          history: record(
            state.history,
            { text: checked, event: "VERIFICATION_SUCCEEDED" },
            { text: allowed, event: "CONSENT_APPROVED", shared: share },
          ),
        },
        `Allowed. ${VERIFIER} received your ${detailNames(REQUEST.fields)}.`,
        "request-heading",
      );
    case "decline":
      if (state.request !== "waiting") return state;
      return move(
        state,
        {
          request: "declined",
          history: record(state.history, {
            text: declined,
            event: "CONSENT_REJECTED",
          }),
        },
        declined,
        "request-heading",
      );
    case "ask-take-back":
      if (state.grant !== "active") return state;
      return move(
        state,
        { grant: "asking" },
        "Take it back? The agent will have to ask again.",
        "take-back-yes",
      );
    case "keep":
      if (state.grant !== "asking") return state;
      return move(
        state,
        { grant: "active" },
        "The permission stays.",
        "take-back",
      );
    case "take-back":
      if (state.grant !== "asking") return state;
      return move(
        state,
        {
          grant: "revoked",
          history: record(state.history, {
            text: "You took the booking permission back.",
            event: "GRANT_REVOKED",
          }),
        },
        "Taken back. The agent will have to ask again.",
        "grant-status",
      );
    case "invitation":
      // Tara's actions belong to her own history, never to Meera's.
      return move(
        state,
        { invitation: action.answer },
        action.answer === "accepted"
          ? "Invitation accepted."
          : "Invitation declined.",
        "invitation-status",
      );
    case "show-all":
      return move(
        state,
        { showAll: true },
        "Showing all history.",
        "history-heading",
      );
    case "reset":
      return move(
        { ...initialState, focus: state.focus },
        {},
        "Sample data is back to the start.",
        "wallet-title",
      );
  }
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const month = (at: string) => MONTHS[Number(at.slice(5, 7)) - 1] ?? "";
const day = (at: string) => Number(at.slice(8, 10));

export const shortDate = (at: string) => `${day(at)} ${month(at).slice(0, 3)}`;
export const clock = (at: string) => at.slice(11, 16);
export const dayTitle = (at: string) =>
  `${at.slice(0, 10) === NOW.slice(0, 10) ? "Today, " : ""}${day(at)} ${month(at)}`;

// Both times are on the sample day.
const minutes = (at: string) =>
  Number(at.slice(11, 13)) * 60 + Number(at.slice(14, 16));
export const minutesLeft = (until: string) => minutes(until) - minutes(NOW);

const times = (n: number) =>
  n === 1 ? "once" : n === 2 ? "twice" : `${n} times`;

// "Demo Hospital, 24 Dec, twice": every place one detail has been.
export function placesOf(history: Entry[], field: DetailId): string[] {
  const seen = new Map<string, number>();
  for (const { at, shared } of history) {
    if (!shared?.fields.includes(field)) continue;
    const place = `${shared.to}, ${shortDate(at)}`;
    seen.set(place, (seen.get(place) ?? 0) + 1);
  }
  return [...seen].map(([place, n]) =>
    n > 1 ? `${place}, ${times(n)}` : place,
  );
}

const WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six"];

export function sharedLine(history: Entry[]): string {
  const shares = history.flatMap((e) => (e.shared ? [e.shared] : []));
  if (shares.length === 0) return "Nothing shared yet.";
  const count = new Set(shares.flatMap((s) => s.fields)).size;
  const to = list([...new Set(shares.map((s) => s.to))]);
  return `${WORDS[count]} ${count === 1 ? "detail" : "details"} shared, ${times(shares.length)}, with ${to}.`;
}

export function byDay(entries: Entry[]): [string, Entry[]][] {
  const days = new Map<string, Entry[]>();
  for (const entry of entries) {
    const key = entry.at.slice(0, 10);
    days.set(key, [...(days.get(key) ?? []), entry]);
  }
  return [...days];
}
