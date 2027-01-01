import { ChevronLeft } from "lucide-react";

import { cn } from "@/lib/utils";

// The one column, 560 px wide on a laptop (docs/DESIGN.md). A short window starts it
// closer to the header, so that the answers stay on screen.
export const column =
  "mx-auto flex w-full max-w-[688px] min-[760px]:max-w-[608px] flex-col px-4 pt-6 pb-12 min-[760px]:px-6 min-[760px]:pt-10 min-[760px]:pb-18 min-[760px]:[@media(max-height:759px)]:pt-7";

export function Page({
  title,
  lead,
  back,
  status,
  notice,
  wide,
  aside,
  children,
}: {
  /** A line above the title. */
  notice?: React.ReactNode;
  title: string;
  lead?: React.ReactNode;
  back?: { href: string; label: string; onClick?: () => void };
  /** The lead says what is loading, and is read out. */
  status?: boolean;
  /** As wide as the header. Only the person's home. */
  wide?: boolean;
  /** Beside the rest on a laptop, below it on a phone. */
  aside?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className={cn(column, wide && "min-[760px]:max-w-[1248px]")}>
      {back && (
        <a
          href={back.href}
          onClick={back.onClick}
          className="mb-3 inline-flex min-h-11 items-center gap-2 self-start"
        >
          <ChevronLeft aria-hidden="true" className="size-5" />
          <span className="underline">{back.label}</span>
        </a>
      )}
      {notice}
      <h1 tabIndex={-1} className="text-title font-semibold text-balance">
        {title}
      </h1>
      {lead && (
        <p
          role={status ? "status" : undefined}
          className="mt-2 text-head leading-normal"
        >
          {lead}
        </p>
      )}
      <div
        className={cn(
          "mt-6 flex flex-col gap-4",
          wide &&
            "min-[1024px]:grid min-[1024px]:grid-cols-[minmax(0,1fr)_340px] min-[1024px]:items-start min-[1024px]:gap-8",
        )}
      >
        {wide ? (
          <div className="flex min-w-0 flex-col gap-4">{children}</div>
        ) : (
          children
        )}
        {aside}
      </div>
    </div>
  );
}

export function Panel({
  className,
  ...props
}: React.ComponentProps<"section">) {
  return (
    <section
      className={cn(
        "min-w-0 overflow-hidden rounded-xl border bg-card",
        className,
      )}
      {...props}
    />
  );
}

export function PanelBody({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div className={cn("px-4 py-5 min-[760px]:p-6", className)} {...props} />
  );
}

// Short facts stand side by side from 760 px up, to keep the answers on screen.
export function Split({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "grid grid-cols-[minmax(0,1fr)] min-[760px]:grid-cols-2",
        className,
      )}
      {...props}
    />
  );
}

export function Facts({
  items,
}: {
  items: { label: string; value: React.ReactNode }[];
}) {
  return (
    <dl className="px-4 py-2 min-[760px]:px-6">
      {items.map(({ label, value }) => (
        <div
          key={label}
          className="flex min-h-13 items-center justify-between min-[760px]:min-h-11 gap-4 border-t py-2 first:border-t-0"
        >
          <dt className="shrink-0 text-muted-foreground">{label}</dt>
          <dd className="min-w-0 text-right font-medium">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
