import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { byDay, clock, dayTitle, type Action, type Entry } from "@/wallet-data";
import { action, code, panel, panelTitle } from "./styles";

const ROWS = 6;

export function History({
  history,
  showAll,
  dispatch,
}: {
  history: Entry[];
  showAll: boolean;
  dispatch: React.Dispatch<Action>;
}) {
  const shown = showAll ? history : history.slice(0, ROWS);
  return (
    <section aria-labelledby="history-heading" className={cn(panel, "p-5")}>
      <h2
        id="history-heading"
        tabIndex={-1}
        className={cn(panelTitle, "outline-none")}
      >
        History
      </h2>
      <p className="text-muted-foreground">The last six months</p>
      {byDay(shown).map(([key, entries]) => (
        <div key={key} className="mt-4">
          <h3 className="text-body font-medium text-muted-foreground">
            {dayTitle(key)}
          </h3>
          <ol className="divide-y">
            {entries.map((entry) => (
              <li key={entry.id} className="flex gap-4 py-3">
                <time dateTime={entry.at} className="w-12 shrink-0">
                  {clock(entry.at)}
                </time>
                <div className="min-w-0">
                  <p>{entry.text}</p>
                  <p className={cn(code, "[overflow-wrap:anywhere]")}>
                    {entry.event ?? "this wallet only"}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      ))}
      {history.length > shown.length && (
        <Button
          variant="outline"
          className={cn(action, "mt-3")}
          onClick={() => dispatch({ type: "show-all" })}
        >
          Show all {history.length}
        </Button>
      )}
    </section>
  );
}
