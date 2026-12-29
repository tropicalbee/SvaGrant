// Signing in to the front desk: staff with their own name, or a practice desk
// that sees only the visitor's own practice copy.
import { useState } from "react";
import { CircleAlert, Lock, User } from "lucide-react";

import { session } from "@/api/browser";
import { ChoiceList, ChoiceRow } from "@/components/app/choice-list";
import { Actions } from "@/components/app/actions";
import { Field } from "@/components/app/field";
import { Page, Panel, PanelBody } from "@/components/app/page";
import { Input } from "@/components/ui/input";
import type { createDesk, DeskState } from "@/desk/session";
import { codeOf, text } from "@/live/http";

import { Note, passwordProblem, Result } from "./parts";
import { useTitle } from "./use";

type Desk = ReturnType<typeof createDesk>;

const WRONG =
  "We could not sign you in. Check both fields. After several tries, wait a few minutes.";
const BUSY = "Too many tries. Wait a minute, then try again.";

// The practice desk belongs to a practice copy: one is made if there is none.
export async function practiceToken() {
  if (!session.practice() || session.expired()) await session.startPractice();
  if (!session.who())
    await session.signIn("meera", session.practicePassword("meera")!);
  return text(
    await session.gateway("/api/v1/citizen/practice-desk", {}, 201),
    "token",
  );
}

export function SignIn({
  desk,
  state,
}: {
  desk: Desk;
  state: Extract<DeskState, { status: "out" }>;
}) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState<string>();
  const [empty, setEmpty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [down, setDown] = useState<"staff" | "practice">();
  const title = "Sign in to the front desk";
  useTitle(title);

  if (state.reason === "signed-out")
    return (
      <Result
        icon="ok"
        title="You are signed out"
        text="No visits or names are shown on this screen now."
        actions={{ yes: { label: "Sign in again", onClick: desk.again } }}
      />
    );

  async function attempt(kind: "staff" | "practice") {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    setDown(undefined);
    try {
      if (kind === "staff") await desk.signIn(name.trim(), password);
      else desk.openPractice(await practiceToken());
    } catch (error) {
      setBusy(false);
      const code = codeOf(error);
      if (code === "AUTHENTICATION_FAILED") setProblem(WRONG);
      else if (code === "RATE_LIMITED") setProblem(BUSY);
      else if (code !== "SWITCHED") setDown(kind);
    }
  }

  if (down)
    return (
      <Result
        icon="warn"
        title={
          down === "staff"
            ? "We can’t sign you in right now"
            : "We can’t open a practice desk right now"
        }
        text={
          down === "staff"
            ? "The hospital system does not answer. Your password was not refused."
            : "The demo does not answer. Nothing was changed."
        }
        note={
          down === "staff"
            ? "Ask people to wait. Don’t register anyone until it is back."
            : undefined
        }
        actions={{
          yes: { label: "Try again", onClick: () => setDown(undefined) },
        }}
      />
    );

  const wrong = problem === WRONG;
  const send = (event: React.FormEvent) => {
    event.preventDefault();
    setEmpty(!password);
    if (!password) return setProblem(undefined);
    if (!name.trim()) return setProblem(WRONG);
    void attempt("staff");
  };

  return (
    <Page title={title} lead="For Demo Hospital staff.">
      {state.reason === "timed-out" && (
        <Panel className="flex gap-4 border-foreground px-4 py-5 min-[760px]:px-6">
          <Lock aria-hidden="true" className="mt-0.5 size-6.5 shrink-0" />
          <div role="status">
            <h2 className="text-head font-medium">You were signed out</h2>
            <p>
              No one used this screen for 15 minutes. Sign in to go on.
            </p>
          </div>
        </Panel>
      )}
      <Panel>
        <PanelBody>
          <form onSubmit={send} noValidate className="flex flex-col gap-5">
            {problem && (
              <p id="sign-in-problem" role="alert" className="flex gap-3">
                <CircleAlert
                  aria-hidden="true"
                  className="mt-0.5 size-5 shrink-0"
                />
                {problem}
              </p>
            )}
            <Field label="Your staff name">
              {(control) => (
                <Input
                  {...control}
                  autoComplete="username"
                  maxLength={64}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  aria-invalid={wrong || undefined}
                  aria-describedby={wrong ? "sign-in-problem" : undefined}
                />
              )}
            </Field>
            <Field
              label="Password"
              error={empty ? passwordProblem("EMPTY") : undefined}
            >
              {(control) => (
                <Input
                  {...control}
                  type="password"
                  autoComplete="current-password"
                  maxLength={256}
                  value={password}
                  onChange={(e) => {
                    setEmpty(false);
                    setPassword(e.target.value);
                  }}
                  {...(wrong
                    ? {
                        "aria-invalid": true,
                        "aria-describedby": "sign-in-problem",
                      }
                    : {})}
                />
              )}
            </Field>
            <Actions
              sending={busy ? "yes" : undefined}
              yes={{ label: "Sign in", type: "submit" }}
            />
            <Note>
              Forgot your password? Ask the person who runs the front desk.
            </Note>
          </form>
        </PanelBody>
      </Panel>
      <ChoiceList>
        <ChoiceRow
          icon={User}
          name="Trying the demo?"
          answer={
            busy
              ? "Opening your desk."
              : "Open a practice desk. Everyone in it is made up."
          }
          onClick={() => void attempt("practice")}
        />
      </ChoiceList>
    </Page>
  );
}
