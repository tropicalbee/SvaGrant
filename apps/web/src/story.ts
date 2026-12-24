import { useCallback, useEffect, useState } from "react";

export type Place = "agent" | "gateway" | "meera" | "hospital";

export type Link = { from: Place; to: Place; label: string };

// The line shown while the run waits for her answer.
const asksHer: Link = { from: "gateway", to: "meera", label: "asks her" };

// A plain sentence and its tool call; both are always shown.
export type Wording = { simple: string; line: string };

export type Step = Wording & {
  link: Link; // drawn from sender to receiver
  waiting?: Wording; // shown while the step waits for Meera
  stopped?: Wording; // shown when she says no
};

// The one list behind the activity column, badge, flow line and announcement.
export const steps: Step[] = [
  {
    simple: "Meera asks for a hospital visit.",
    line: "create_workflow · workflow DRAFT",
    link: { from: "meera", to: "agent", label: "asks" },
  },
  {
    simple: "The agent asks to book it once.",
    line: "request_delegation · grant PROPOSED",
    link: { from: "agent", to: "gateway", label: "requests" },
  },
  {
    simple: "Meera says yes, for 15 minutes.",
    line: "citizen approve · grant ACTIVE, 1 use, 15 min",
    link: { from: "meera", to: "gateway", label: "approves" },
    waiting: {
      simple: "Meera says yes, for 15 minutes.",
      line: "Waiting for Meera",
    },
    stopped: {
      simple: "Meera said not now. Nothing was booked.",
      line: "no citizen approval · no booking permission",
    },
  },
  {
    simple: "Meera tells the hospital what the visit is for.",
    line: "private form · hospital only",
    link: { from: "meera", to: "hospital", label: "private form" },
  },
  {
    simple: "The hospital needs her name and date of birth.",
    line: "request_identity_verification · consent PENDING",
    link: { from: "gateway", to: "meera", label: "asks her" },
  },
  {
    simple: "Meera allows the two details.",
    line: "wallet decision · consent APPROVED",
    link: { from: "meera", to: "gateway", label: "allows" },
    waiting: {
      simple: "Meera allows the two details.",
      line: "Waiting for Meera",
    },
    stopped: {
      simple: "Meera said no. Nothing was sent.",
      line: "wallet decision · consent REJECTED",
    },
  },
  {
    simple: "Her wallet sends them straight to the hospital.",
    line: "wallet presentation · AWAITING_PRESENTATION",
    link: { from: "meera", to: "hospital", label: "2 details" },
  },
  {
    simple: "The hospital checks them and signs a receipt.",
    line: "hospital receipt · verification VERIFIED",
    link: { from: "hospital", to: "gateway", label: "receipt" },
  },
  // Sharing details does not authorize the booking: she confirms it apart.
  {
    simple: "Meera confirms the booking.",
    line: "citizen approve · READY_FOR_EXECUTION",
    link: { from: "meera", to: "gateway", label: "confirms" },
    waiting: {
      simple: "Meera confirms the booking.",
      line: "request_operation_authorization",
    },
    // Live mode then cancels the workflow and scripted mode has none, so the
    // line names no state.
    stopped: {
      simple: "Meera did not confirm. Nothing was booked.",
      line: "no citizen approval · no booking authorized",
    },
  },
  {
    simple: "Booked. The agent saw none of her details.",
    line: "execute_authorized_operation · SUCCEEDED",
    link: { from: "gateway", to: "hospital", label: "books" },
  },
];

export const PERMIT = 2;
export const FORM = 3;
export const ALLOW = 5;
export const CONFIRM = 8;
const PACE_MS = 1800;

export type Phase =
  | "locked" // live only: the wallet is not unlocked
  | "ready" // live only: unlocked, the agent not yet asked
  | "streaming"
  | "permission"
  | "form"
  | "waiting"
  | "verifying"
  | "reauth" // live only: the password check is too old
  | "confirm"
  | "booking"
  | "done"
  | "unpermitted"
  | "declined"
  | "unconfirmed"
  | "failed"; // live only

export type StepState = "pending" | "current" | "done" | "stopped";

// The private form's answers that the confirmation shows. The reason is not kept.
export type Visit = { department: string; slot: string };
export type Intent = Visit & { reason: string };

const WAITING: Phase[] = ["permission", "form", "waiting", "reauth", "confirm"];
const STOPPED: Phase[] = ["unpermitted", "declined", "unconfirmed", "failed"];

// What the activity column, flow line and announcement show for a position.
export function present(step: number, phase: Phase) {
  const waiting = WAITING.includes(phase);
  const stopped = STOPPED.includes(phase);
  const stateOf = (i: number): StepState => {
    if (i < step) return "done";
    if (i > step) return "pending";
    return stopped ? "stopped" : "current";
  };
  const current = steps[Math.min(step, steps.length - 1)];
  // A failure is not her decision: it keeps the step's own words.
  const hers = stopped && phase !== "failed";
  const wording =
    (hers ? current?.stopped : waiting ? current?.waiting : current) ?? current;
  return {
    waiting,
    stateOf,
    link:
      stopped || step < 0
        ? null
        : waiting && step !== FORM
          ? asksHer
          : (current?.link ?? null),
    announcement:
      step < 0 || !wording
        ? ""
        : `${wording.simple}${waiting ? " Waiting for Meera." : ""}`,
  };
}

// step is -1 before the run and steps.length after it.
const idle = {
  run: 0,
  step: -1,
  permitted: false,
  visit: null as Visit | null,
  allowed: false,
  confirmed: false,
  stopped: false,
};

function phaseOf(state: typeof idle): Phase {
  const { step, permitted, visit, allowed, confirmed, stopped } = state;
  if (stopped) {
    if (step === PERMIT) return "unpermitted";
    return step === ALLOW ? "declined" : "unconfirmed";
  }
  if (step >= steps.length) return "done";
  if (step === PERMIT && !permitted) return "permission";
  if (step === FORM && !visit) return "form";
  if (step < ALLOW) return "streaming";
  if (step < CONFIRM) return allowed ? "verifying" : "waiting";
  return confirmed ? "booking" : "confirm";
}

export function useStory() {
  const [state, setState] = useState(idle);
  const { run, step, stopped, visit } = state;
  const phase = phaseOf(state);
  const view = present(step, phase);
  const { waiting } = view;

  // One timer, owned by the current step: Replay, a stop, unmounting and
  // StrictMode's second mount all clear it.
  useEffect(() => {
    if (step < 0 || step >= steps.length || waiting || stopped) return;
    const timer = window.setTimeout(
      () => setState((s) => ({ ...s, step: s.step + 1 })),
      PACE_MS,
    );
    return () => clearTimeout(timer);
  }, [run, step, waiting, stopped]);

  const begin = useCallback(
    () => setState((s) => (s.step < 0 ? { ...s, step: 0 } : s)),
    [],
  );
  const replay = () => setState((s) => ({ ...idle, run: s.run + 1, step: 0 }));
  const permit = () => setState((s) => ({ ...s, permitted: true }));
  const sendForm = ({ department, slot }: Intent) =>
    setState((s) => ({ ...s, visit: { department, slot } }));
  const approve = () => setState((s) => ({ ...s, allowed: true }));
  const confirm = () => setState((s) => ({ ...s, confirmed: true }));
  // Decline and Not now both stop the run at the step that was asking.
  const stop = () => setState((s) => ({ ...s, stopped: true }));

  return {
    run,
    step,
    phase,
    visit,
    ...view,
    begin,
    replay,
    permit,
    sendForm,
    approve,
    confirm,
    stop,
  };
}
