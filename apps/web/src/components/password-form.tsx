import { useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { explain } from "@/live/errors";

// A failure the person can act on, with the real code beside it.
export function Notice({ code }: { code: string | null }) {
  const explanation = code ? explain(code) : null;
  return (
    <p role="alert" className="text-[13px] text-destructive empty:hidden">
      {explanation && (
        <>
          {explanation.text} {explanation.next}{" "}
          <code className="font-mono">{code}</code>
        </>
      )}
    </p>
  );
}

// The password lives in this input until it is sent, then it is cleared.
export function PasswordForm({
  label,
  note,
  submitLabel,
  disabled,
  notice,
  onSubmit,
  secondary,
}: {
  label: string;
  note?: ReactNode;
  submitLabel: string;
  disabled: boolean;
  notice: string | null;
  onSubmit: (password: string) => void;
  secondary?: { label: string; onClick: () => void };
}) {
  const [password, setPassword] = useState("");
  const [empty, setEmpty] = useState(false);

  return (
    <form
      className="mt-auto pt-5"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (disabled) return;
        setEmpty(!password);
        if (!password) return;
        setPassword("");
        onSubmit(password);
      }}
    >
      <label htmlFor="pw" className="text-sm font-medium">
        {label}
      </label>
      <Input
        id="pw"
        type="password"
        autoComplete="off"
        className="mt-2 h-11"
        value={password}
        disabled={disabled}
        aria-invalid={empty || notice ? true : undefined}
        aria-describedby="pw-note"
        onChange={(e) => setPassword(e.target.value)}
      />
      <div id="pw-note" className="mt-1.5 min-h-5">
        {empty ? (
          <p role="alert" className="text-[13px] text-destructive">
            Enter your wallet password first.
          </p>
        ) : notice ? (
          <Notice code={notice} />
        ) : (
          <p className="text-[13px] text-muted-foreground">{note}</p>
        )}
      </div>
      <div className={secondary ? "mt-2 grid grid-cols-2 gap-2" : "mt-2 grid"}>
        {secondary && (
          <Button
            type="button"
            variant="outline"
            className="h-11"
            disabled={disabled}
            onClick={secondary.onClick}
          >
            {secondary.label}
          </Button>
        )}
        <Button type="submit" className="h-11" disabled={disabled}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
