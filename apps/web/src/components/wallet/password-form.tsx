import { useId } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { action } from "./styles";

// The password is never read into state: the sample accepts any word.
export function PasswordForm({
  label,
  submit,
  onSubmit,
  onCancel,
}: {
  label: string;
  submit: string;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const hint = `${id}-hint`;
  return (
    <form
      className="mt-3 animate-in duration-200 fade-in"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel();
      }}
    >
      <label htmlFor={id} className="block font-medium">
        {label}
      </label>
      <Input
        id={id}
        type="password"
        required
        autoFocus
        autoComplete="off"
        aria-describedby={hint}
        className="mt-1 h-11 md:text-base"
      />
      <p id={hint} className="mt-1 text-muted-foreground">
        This is a sample, so any word works.
      </p>
      <div className="mt-3 flex flex-wrap gap-3">
        <Button type="submit" className={action}>
          {submit}
        </Button>
        <Button
          type="button"
          variant="outline"
          className={action}
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
