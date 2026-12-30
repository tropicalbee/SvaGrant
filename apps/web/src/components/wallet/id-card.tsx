import { Lock } from "lucide-react";

import meeraFace from "@/assets/meera-face.webp";
import { cn } from "@/lib/utils";
import {
  DETAILS,
  PEOPLE,
  placesOf,
  type Entry,
  type Person,
} from "@/wallet-data";
import { panel } from "./styles";

export function IdCard({
  person,
  history,
  locked = false,
}: {
  person: Person;
  history: Entry[];
  locked?: boolean;
}) {
  const { name, fullName, number } = PEOPLE.find((p) => p.id === person)!;
  return (
    <section
      aria-label={`${name}'s identity card`}
      className={cn(panel, "overflow-hidden")}
    >
      {/* Portrait, name and number, laid out as a card. No emblem. */}
      <div className="flex items-center gap-4 border-b bg-muted p-5">
        <div className="flex size-20 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-card text-title font-medium">
          {person === "meera" ? (
            <img
              src={meeraFace}
              alt="Portrait of Meera"
              width={80}
              height={80}
              className="size-full object-cover"
            />
          ) : (
            <span aria-hidden="true">{name.charAt(0)}</span>
          )}
        </div>
        <div className="min-w-0">
          <p className="text-head font-medium">{fullName}</p>
          <p className="mt-0.5 tabular-nums">
            <span className="sr-only">Identity number ending </span>
            <span aria-hidden="true">XXXX XXXX </span>
            {number}
          </p>
          <p className="mt-0.5 text-body text-muted-foreground">
            Demo identity, made up
          </p>
        </div>
      </div>

      {locked && (
        <p className="flex items-center gap-2 border-b px-5 py-3 font-medium">
          <Lock className="size-4" aria-hidden="true" />
          Sharing is locked
        </p>
      )}

      <h2 className="px-5 pt-4 text-body text-muted-foreground">
        Where each detail has been
      </h2>
      <ul className="px-5 pb-2">
        {DETAILS.map(({ id, label }) => {
          const places = placesOf(history, id);
          const shared = places.length > 0;
          return (
            <li key={id} className="flex gap-3 border-b py-3 last:border-b-0">
              {/* Solid: it has left the wallet. Empty: it never has. */}
              <span
                aria-hidden="true"
                className={cn(
                  "mt-1.5 size-3 shrink-0 rounded-full border-2 transition-colors duration-200",
                  shared
                    ? "border-foreground bg-foreground"
                    : "border-muted-foreground",
                )}
              />
              <div className="min-w-0">
                <p className="font-medium">{label}</p>
                {shared ? (
                  places.map((place) => <p key={place}>{place}</p>)
                ) : (
                  <p className="text-muted-foreground">
                    Never left this wallet
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
