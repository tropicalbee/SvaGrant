import { Page, Panel } from "@/components/app/page";
import { cn } from "@/lib/utils";

// Grey shapes stand where the content will be. They do not move.
function Bar({ className }: { className: string }) {
  return <span className={cn("block h-4 rounded-sm bg-border", className)} />;
}

export function LoadingRows({ count = 3 }: { count?: number }) {
  return (
    <Panel aria-hidden="true" className="divide-y">
      {Array.from({ length: count }, (_, i) => (
        <div
          key={i}
          className="grid min-h-21 grid-cols-[22px_minmax(0,1fr)] items-center gap-4 p-4 min-[760px]:min-h-16 min-[760px]:gap-5 min-[760px]:px-6 min-[760px]:py-3"
        >
          <Bar className="size-5.5" />
          <span className="grid gap-2.5">
            <Bar className="h-4.5 w-[45%]" />
            <Bar className="w-3/4" />
          </span>
        </div>
      ))}
    </Panel>
  );
}

export function LoadingBox() {
  return (
    <Panel aria-hidden="true">
      <div className="divide-y px-4 py-2 min-[760px]:px-6">
        {[0, 1, 2].map((i) => (
          <div key={i} className="flex min-h-13 items-center justify-between">
            <Bar className="w-[28%]" />
            <Bar className="w-[36%]" />
          </div>
        ))}
      </div>
      <div className="flex gap-3 border-t px-4 py-5 min-[760px]:p-6">
        <Bar className="h-12 flex-1 rounded-md" />
        <Bar className="h-12 flex-1 rounded-md" />
      </div>
    </Panel>
  );
}

export function LoadingPage({
  title,
  what,
  rows,
  wide,
}: {
  title: string;
  what: string;
  /** A list of this many rows; without it, a question with two answers. */
  rows?: number;
  wide?: boolean;
}) {
  return (
    <Page title={title} lead={what} status wide={wide}>
      {rows ? <LoadingRows count={rows} /> : <LoadingBox />}
    </Page>
  );
}
