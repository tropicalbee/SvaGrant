import { useEffect, useRef } from "react";
import { EyeOff } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";

import { AskCard, FailedCard, UnlockCard } from "@/components/live-cards";
import { PasswordForm } from "@/components/password-form";
import { chip, ConfirmCard, ReceiptCard } from "@/components/result-cards";
import { Badge } from "@/components/ui/badge";
import { PermissionCard, VisitForm } from "@/components/visit-cards";
import type { Demo } from "@/live/use-demo";
import { cn } from "@/lib/utils";
import { FORM, type Phase } from "@/story";

type Card =
  | "unlock"
  | "ask"
  | "permission"
  | "visit"
  | "consent"
  | "confirm"
  | "receipt"
  | "failed";

const titles: Record<Card, string> = {
  unlock: "Wallet",
  ask: "Wallet",
  permission: "Booking permission",
  visit: "Private form",
  consent: "Consent request",
  confirm: "Booking confirmation",
  receipt: "Receipt",
  failed: "Stopped",
};

function cardOf(phase: Phase, step: number): Card {
  if (phase === "locked" || phase === "reauth") return "unlock";
  if (phase === "ready") return "ask";
  if (phase === "failed") return "failed";
  if (phase === "done") return "receipt";
  if (["confirm", "booking", "unconfirmed"].includes(phase)) return "confirm";
  if (step < FORM) return "permission";
  return step === FORM ? "visit" : "consent";
}

// The buttons just used are gone or disabled: keep focus in this panel.
const refocus: Phase[] = [
  "ready",
  "form",
  "reauth",
  "confirm",
  "done",
  "unpermitted",
  "declined",
  "unconfirmed",
  "failed",
];

function ConsentCard({ demo }: { demo: Demo }) {
  const asking = demo.phase === "waiting" && !demo.busy;
  return (
    <>
      <p className="mt-3 text-body font-medium">
        Demo Hospital wants to verify 2 details
      </p>
      <p className="mt-1 text-body text-muted-foreground">
        For patient registration. The agent never sees them.
      </p>

      <dl className="mt-4 divide-y border-y text-body">
        <div className="flex justify-between gap-2 py-3">
          <dt className="text-muted-foreground">Full name</dt>
          <dd className="font-medium">Meera Raman</dd>
        </div>
        <div className="flex justify-between gap-2 py-3">
          <dt className="text-muted-foreground">Date of birth</dt>
          <dd className="font-medium">12 May 1964</dd>
        </div>
      </dl>

      <p className="mt-4 flex items-center gap-2 text-body text-muted-foreground">
        <EyeOff className="size-4" aria-hidden="true" />
        Not shared
      </p>
      <ul className="mt-2 flex flex-wrap gap-1.5">
        {["Identity number", "Address", "Gender", "Region"].map((c) => (
          <li key={c}>
            <Badge
              variant="outline"
              className={cn(
                chip,
                "border-dashed font-normal text-muted-foreground",
              )}
            >
              {c}
            </Badge>
          </li>
        ))}
      </ul>

      {demo.phase === "declined" ? (
        <p className="mt-auto pt-6 text-body">
          You declined. Nothing was shared.
        </p>
      ) : (
        <PasswordForm
          label="Re-enter your wallet password"
          note={demo.mode === "live" ? null : "Demo: any password works."}
          submitLabel={demo.phase === "verifying" ? "Checking" : "Allow"}
          disabled={!asking}
          notice={demo.notice}
          onSubmit={demo.allow}
          secondary={{ label: "Decline", onClick: demo.decline }}
        />
      )}
    </>
  );
}

export function ConsentPanel({ demo }: { demo: Demo }) {
  const reduce = useReducedMotion();
  const heading = useRef<HTMLHeadingElement>(null);
  const card = cardOf(demo.phase, demo.step);

  useEffect(() => {
    if (refocus.includes(demo.phase)) {
      heading.current?.focus({ preventScroll: true });
    }
  }, [demo.phase]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between gap-2 px-5 pt-5">
        <h3
          ref={heading}
          tabIndex={-1}
          className="text-body font-medium outline-none"
        >
          {titles[card]}
        </h3>
        {/* Sample references; a live run shows none it did not receive. */}
        {demo.mode !== "live" && (card === "consent" || card === "receipt") && (
          <span className="font-mono text-frame text-muted-foreground">
            {card === "receipt" ? "rcpt_7f3a2c91" : "csr_2f8a61"}
          </span>
        )}
      </div>

      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={card}
          initial={reduce ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduce ? 0 : 0.25 }}
          className="flex flex-1 flex-col px-5 pb-5"
        >
          {card === "unlock" && <UnlockCard demo={demo} />}
          {card === "ask" && <AskCard demo={demo} />}
          {card === "permission" && <PermissionCard demo={demo} />}
          {card === "visit" && <VisitForm demo={demo} />}
          {card === "consent" && <ConsentCard demo={demo} />}
          {card === "confirm" && <ConfirmCard demo={demo} />}
          {card === "receipt" && <ReceiptCard demo={demo} />}
          {card === "failed" && <FailedCard demo={demo} />}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}
