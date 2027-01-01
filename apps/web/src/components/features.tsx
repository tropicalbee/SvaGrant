import { Lock, LockOpen } from "lucide-react";

import meeraFace from "@/assets/meera-face.webp";
import { cn } from "@/lib/utils";
import { scripted } from "@/scripted/on";

// Each piece is an illustration: static, not focusable, described by its label.
function Piece({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      role="img"
      aria-label={label}
      className={cn("select-none text-frame", className)}
    >
      {children}
    </div>
  );
}

const box = "rounded-lg border bg-page p-4";
const circle =
  "flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-full border bg-muted font-medium";

function Meera() {
  return (
    <img
      src={meeraFace}
      alt=""
      width={40}
      height={40}
      className="size-full object-cover"
    />
  );
}

// Newest first.
const history = [
  "Demo Hospital booked your visit",
  "You confirmed the booking",
  "The hospital checked two details",
  "You allowed two details",
];

const profiles = [
  { name: "Meera", open: true },
  { name: "Tara", open: false },
];

function Cell({
  title,
  text,
  className,
  children,
}: {
  title: string;
  text: string;
  className: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col justify-between gap-5 bg-card p-5",
        className,
      )}
    >
      {children}
      <div>
        <h3 className="text-body font-medium">{title}</h3>
        <p className="mt-1 text-body text-muted-foreground">{text}</p>
      </div>
    </div>
  );
}

export function Features() {
  return (
    <section id="features" className="scroll-mt-14 border-b">
      <div className="wrap py-12 lg:py-[72px]">
        <h2 className="section-title">You stay in charge</h2>
        <a
          href="#/wallet"
          className="mt-2 inline-flex min-h-11 items-center text-body underline hover:text-muted-foreground"
        >
          Open Meera's ID wallet
        </a>
        {scripted && (
          <p className="mt-2 max-w-[60ch] text-body text-muted-foreground">
            This demo leaves out family, switching person and the hospital desk.
            The whole app has them.
          </p>
        )}

        {/* The 1px gap over bg-border draws the lines between cells. */}
        <div className="mt-6 grid gap-px overflow-hidden rounded-xl border bg-border md:grid-cols-2 lg:mt-8 lg:grid-cols-3">
          <Cell
            title="Take permission back"
            text="Take it back any time before the booking starts."
            className="md:order-1 md:col-span-2 lg:col-start-1 lg:row-start-1"
          >
            <Piece
              label="Permission to book one hospital visit, not used, taken back. The AI agent can’t book."
              className={box}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="font-medium">Book one hospital visit</div>
                  <div className="text-muted-foreground">0 of 1 used</div>
                </div>
                <span className="translate-y-px rounded-md border border-input bg-muted px-3 py-1.5 font-medium">
                  Take it back
                </span>
              </div>
              <div className="mt-3 flex flex-wrap justify-between gap-2 border-t pt-3">
                <span className="font-medium">Taken back</span>
                <span className="text-muted-foreground">
                  The AI agent can’t book
                </span>
              </div>
            </Piece>
          </Cell>

          <Cell
            title="Stop all sharing"
            text="Every request for your details is refused until you turn sharing on again."
            className="md:order-2 lg:col-start-1 lg:row-start-2"
          >
            <Piece
              label="Meera's ID wallet with all sharing stopped. Requests are refused."
              className={box}
            >
              <span className="inline-block rounded-md border border-input bg-muted px-3 py-1.5 font-medium">
                Stop all sharing
              </span>
              <p className="mt-2 text-muted-foreground">Requests are refused</p>
            </Piece>
          </Cell>

          <Cell
            title="Bring family along"
            text="Meera can ask Tara to come with her. Tara approves her own details herself."
            className="md:order-4 md:col-span-2 lg:col-start-1 lg:row-start-3"
          >
            <Piece
              label="Meera invited Tara. Tara approved her own details."
              className={cn(box, "grid gap-4 sm:grid-cols-2")}
            >
              <div className="flex items-center gap-3">
                <span className={circle}>
                  <Meera />
                </span>
                <span>Meera: invited Tara</span>
              </div>
              <div className="flex items-center gap-3">
                <span className={circle}>T</span>
                <span>Tara: approved her own details</span>
              </div>
            </Piece>
          </Cell>

          <Cell
            title="Share one ID wallet at home"
            text="Each person has their own password. Switching person locks the last one."
            className="md:order-3 lg:col-start-3 lg:row-start-3"
          >
            <Piece
              label="Two people in one ID wallet. Meera is unlocked. Tara is locked."
              className="grid grid-cols-2 gap-1 text-center text-frame"
            >
              {profiles.map((p, i) => {
                const Icon = p.open ? LockOpen : Lock;
                return (
                  <div
                    key={i}
                    className="flex min-w-0 flex-col items-center gap-1"
                  >
                    <span
                      className={cn(
                        circle,
                        p.open && "border-2 border-foreground",
                      )}
                    >
                      {p.name === "Meera" ? <Meera /> : p.name.charAt(0)}
                    </span>
                    <Icon className="size-3.5 text-muted-foreground" />
                    <span>{p.name}</span>
                  </div>
                );
              })}
            </Piece>
          </Cell>

          <Cell
            title="Look back"
            text="See what was asked, allowed and checked over the last six months."
            className="md:order-5 lg:col-start-3 lg:row-span-2 lg:row-start-1"
          >
            <Piece label={`History, newest first: ${history.join(". ")}.`}>
              <ol className="divide-y border-y">
                {history.map((line) => (
                  <li key={line} className="py-3 lg:py-5">
                    {line}
                  </li>
                ))}
              </ol>
            </Piece>
          </Cell>

          <Cell
            title="Register another way"
            text="No digital ID? Hospital staff can register you, and the receipt says so."
            className="md:order-6 lg:col-start-2 lg:row-start-2"
          >
            <Piece
              label="Receipt: checked by hospital staff, not with a digital ID."
              className="border-y border-dashed py-4 text-center"
            >
              <p className="font-medium">Checked by hospital staff</p>
              <p className="mt-1 text-muted-foreground">
                Not with a digital ID
              </p>
            </Piece>
          </Cell>
        </div>
      </div>
    </section>
  );
}
