import { Field } from "@/components/app/field";
import { Input } from "@/components/ui/input";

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
      {(control) => (
        <Input
          type="password"
          autoComplete="current-password"
          {...props}
          {...control}
        />
      )}
    </Field>
  );
}
