import { useId } from "react";
import { ChevronDown, CircleAlert } from "lucide-react";

import { cn } from "@/lib/utils";

export type ControlProps = {
  id: string;
  "aria-invalid"?: true;
  "aria-describedby"?: string;
};

// The label above the field, the error between the two, in words with an icon.
export function Field({
  label,
  hint,
  error,
  className,
  children,
}: {
  label: React.ReactNode;
  hint?: React.ReactNode;
  error?: string;
  className?: string;
  children: (props: ControlProps) => React.ReactNode;
}) {
  const id = useId();
  const described = [error && `${id}-error`, hint && `${id}-hint`]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={cn("flex min-w-0 flex-col gap-2", className)}>
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      {error && (
        <p
          id={`${id}-error`}
          role="alert"
          className="flex items-center gap-2 font-medium"
        >
          <CircleAlert aria-hidden="true" className="size-4 shrink-0" />
          {error}
        </p>
      )}
      {children({
        id,
        "aria-invalid": error ? true : undefined,
        "aria-describedby": described || undefined,
      })}
      {hint && (
        <p id={`${id}-hint`} className="text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  );
}

// The browser's arrow differs from one system to the next, so this draws one.
export function Select({
  className,
  ...props
}: React.ComponentProps<"select">) {
  return (
    <span className="relative block">
      <select
        className={cn(
          "h-12 w-full min-w-0 min-[760px]:h-10 cursor-pointer appearance-none rounded-md border border-input bg-card pr-10 pl-3 text-body aria-invalid:border-2 aria-invalid:border-foreground",
          className,
        )}
        {...props}
      />
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 right-3 size-5 -translate-y-1/2 text-muted-foreground"
      />
    </span>
  );
}
