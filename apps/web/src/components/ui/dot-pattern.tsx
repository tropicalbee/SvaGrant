import { useId } from "react";

import { cn } from "@/lib/utils";

/** A still grid of dots behind its parent, coloured by the text colour. */
export function DotPattern({
  width,
  height,
  cr,
  className,
}: {
  width: number;
  height: number;
  cr: number;
  className?: string;
}) {
  const id = useId();
  return (
    <svg
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-0 h-full w-full text-border",
        className,
      )}
    >
      <pattern
        id={id}
        width={width}
        height={height}
        patternUnits="userSpaceOnUse"
      >
        <circle cx={1} cy={1} r={cr} fill="currentColor" />
      </pattern>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  );
}
