import { Lock, LockOpen } from "lucide-react";

import meeraFace from "@/assets/meera-face.webp";
import { cn } from "@/lib/utils";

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
      className={cn("select-none text-sm", className)}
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
      loading="lazy"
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
  { name: "", open: false },
  { name: "", open: false },
  { name: "", open: false },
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
        <h3 className="text-base font-medium">{title}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{text}</p>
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
          className="mt-2 inline-flex min-h-11 items-center text-base underline hover:text-muted-foreground"
        >
          Open Meera's wallet
        </a>

        {/* The 1px gap over bg-border draws the lines between cells. */}
        <div className="mt-6 grid gap-px overflow-hidden rounded-xl border bg-border md:grid-cols-2 lg:mt-8 lg:grid-cols-3">
          <Cell
            title="Take permission back"
            text="Withdraw it any time before the booking starts."
            className="md:order-1 md:col-span-2 lg:col-start-1 lg:row-start-1"
          >
            <Piece
              label="Permission book_appointment, 0 of 1 used, withdrawn: GRANT_REVOKED."
              className={box}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="font-mono text-[13px]">book_appointment</div>
                  <div className="text-muted-foreground">0 of 1 used</div>
                </div>
                <span className="translate-y-px rounded-md border border-foreground/40 bg-muted px-3 py-1.5 font-medium">
                  Withdraw
                </span>
              </div>
              <div className="mt-3 flex flex-wrap justify-between gap-2 border-t pt-3">
                <span className="font-medium">Withdrawn</span>
                <span className="font-mono text-[13px] text-muted-foreground">
                  GRANT_REVOKED
                </span>
              </div>
            </Piece>
          </Cell>

          <Cell
            title="Lock sharing"
            text="Lock your wallet and every request for your details is refused until you unlock it."
            className="md:order-2 lg:col-start-1 lg:row-start-2"
          >
            <Piece
              label="Meera's wallet with sharing lock switched on. Requests are refused."
              className={box}
            >
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium">Meera's wallet</span>
                <span className="flex h-6 w-10 shrink-0 justify-end rounded-full bg-foreground p-0.5">
                  <span className="size-5 rounded-full bg-background" />
                </span>
              </div>
              <p className="mt-2 text-muted-foreground">Requests are refused</p>
            </Piece>
          </Cell>

          <Cell
            title="Bring family along"
            text="Meera can invite Tara as her attendant. Tara approves her own details herself."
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
            title="Share one wallet at home"
            text="Up to five people, each with their own password. Switching person locks the last one."
            className="md:order-3 lg:col-start-3 lg:row-start-3"
          >
            <Piece
              label="Five profiles in one wallet. Meera is unlocked. Tara and three empty places are locked."
              className="grid grid-cols-5 gap-1 text-center text-[13px]"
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
                        !p.name && "border-dashed bg-transparent",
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
              label="Receipt: checked by hospital staff, assisted_unverified."
              className="border-y border-dashed py-4 text-center"
            >
              <p className="font-medium">Checked by hospital staff</p>
              <p className="mt-1 font-mono text-[13px] text-muted-foreground">
                assisted_unverified
              </p>
            </Piece>
          </Cell>
        </div>
      </div>
    </section>
  );
}
