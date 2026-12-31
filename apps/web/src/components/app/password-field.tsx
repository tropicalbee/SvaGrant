import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";

import { Field } from "@/components/app/field";
import { Input } from "@/components/ui/input";

export function PasswordInput(props: React.ComponentProps<"input">) {
  const [shown, setShown] = useState(false);
  const Icon = shown ? EyeOff : Eye;
  return (
    <span className="relative block">
      {/* Shown as text, some browsers would send it to a spelling service. */}
      <Input
        autoComplete="current-password"
        autoCapitalize="none"
        spellCheck={false}
        {...props}
        type={shown ? "text" : "password"}
        className="pr-12"
      />
      <button
        type="button"
        aria-label={shown ? "Hide password" : "Show password"}
        onClick={() => setShown(!shown)}
        className="absolute inset-y-0 right-0 flex w-11 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:-outline-offset-4"
      >
        <Icon aria-hidden="true" className="size-5 min-[760px]:size-4.5" />
      </button>
    </span>
  );
}

export function PasswordField({
  label,
  error,
  practice,
  ...props
}: {
  label: string;
  error?: string;
  /** Only a visitor's own practice copy has one to show, never a real account. */
  practice?: string;
} & React.ComponentProps<"input">) {
  return (
    <Field
      label={label}
      error={error}
      hint={
        practice && (
          <>
            Your practice password is{" "}
            <strong className="font-medium text-foreground">{practice}</strong>
          </>
        )
      }
    >
      {(control) => <PasswordInput {...props} {...control} />}
    </Field>
  );
}
