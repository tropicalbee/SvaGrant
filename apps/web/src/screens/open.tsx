// "Open your wallet": pick who you are and type that person's password.
import { useState } from "react";

import { session } from "@/api/browser";
import { names, type Persona } from "@/api/session";
import meera from "@/assets/meera-face.webp";
import { codeOf } from "@/live/http";
import { scripted } from "@/scripted/on";
import { cn } from "@/lib/utils";

import { CopyEnded, Password, passwordProblem, Question } from "./parts";

export function OpenWallet({
  only,
  back,
  title = "Open your ID wallet",
  button = "Open my ID wallet",
  done,
}: {
  /** The invited person signs in as herself. */
  only?: Persona;
  back?: () => void;
  title?: string;
  button?: string;
  done: () => void;
}) {
  const [persona, setPersona] = useState<Persona>(only ?? "meera");
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [ended, setEnded] = useState(false);

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!password) return setProblem(passwordProblem("EMPTY"));
    setBusy(true);
    setProblem(undefined);
    try {
      await session.signIn(persona, password);
    } catch (error) {
      setBusy(false);
      const code = codeOf(error);
      if (code === "GUEST_ENDED") setEnded(true);
      else if (code !== "SWITCHED") setProblem(passwordProblem(code));
      return;
    }
    done();
  }

  // The scripted demo has no Tara.
  const one = only ?? (scripted ? "meera" : undefined);
  const picks = (one ? [one] : (["meera", "tara"] as const)).map((id) => (
    <label
      key={id}
      className="flex min-h-18 cursor-pointer items-center gap-3 rounded-lg border border-input p-4 has-checked:border-2 has-checked:border-foreground has-checked:p-[15px]"
    >
      <input
        type="radio"
        name="who"
        checked={persona === id}
        onChange={() => {
          setPersona(id);
          setPassword("");
          setProblem(undefined);
        }}
        className="size-5 accent-foreground"
      />
      {id === "meera" ? (
        <img
          src={meera}
          alt=""
          className="size-10 rounded-full border bg-photo"
        />
      ) : (
        <span
          aria-hidden="true"
          className="flex size-10 items-center justify-center rounded-full border bg-muted"
        >
          T
        </span>
      )}
      {names[id]}
    </label>
  ));

  if (ended) return <CopyEnded />;

  return (
    <Question
      title={title}
      lead={
        only
          ? "Sign in as yourself to get your pass."
          : scripted
            ? "You are Meera."
            : "Who are you?"
      }
      onSubmit={send}
      field={
        <div className="flex flex-col gap-6">
          <fieldset
            className={cn("grid gap-3", !one && "min-[380px]:grid-cols-2")}
          >
            <legend className="sr-only">Who are you?</legend>
            {picks}
          </fieldset>
          <div>
            <Password
              persona={persona}
              owner={`${names[persona]}’s`}
              value={password}
              onChange={setPassword}
              error={problem}
            />
            {!scripted && (
              <p className="mt-3 text-muted-foreground">
                Each person has their own password.
              </p>
            )}
          </div>
        </div>
      }
      no={back && { label: "Go back", onClick: back }}
      yes={{
        label: button,
        type: "submit",
      }}
      sending={busy ? "yes" : undefined}
    />
  );
}
