import { Probes } from "@/components/live-cards";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { timeOf } from "@/components/visit-cards";
import type { Demo } from "@/live/use-demo";

export const chip = "h-6 text-frame";

export function ReceiptCard({ demo }: { demo: Demo }) {
  return (
    <>
      {demo.mode === "live" ? (
        // The page receives no receipt, so it claims no signature of its own.
        <p className="mt-4 text-body font-medium">
          The hospital checked the two details. SvaGrant accepted its signed
          receipt.
        </p>
      ) : (
        <>
          <p className="mt-4 text-body font-medium">Signature verified</p>
          <p className="text-body text-muted-foreground">
            Signed by Demo Hospital, ES256
          </p>
        </>
      )}
      <dl className="mt-5 divide-y border-y text-body">
        <div className="flex flex-wrap items-center justify-between gap-2 py-3">
          <dt className="text-muted-foreground">Checked</dt>
          <dd className="flex flex-wrap gap-1.5">
            <Badge variant="outline" className={`${chip} font-mono`}>
              full_name
            </Badge>
            <Badge variant="outline" className={`${chip} font-mono`}>
              date_of_birth
            </Badge>
          </dd>
        </div>
        <div className="flex justify-between gap-2 py-3">
          <dt className="text-muted-foreground">Values seen by the agent</dt>
          <dd className="font-medium">None</dd>
        </div>
        <div className="flex justify-between gap-2 py-3">
          <dt className="text-muted-foreground">Booking</dt>
          <dd className="font-medium">Confirmed</dd>
        </div>
        <div className="flex justify-between gap-2 py-3">
          <dt className="text-muted-foreground">Booking permission</dt>
          <dd className="font-medium">Used, 1 of 1</dd>
        </div>
      </dl>
      {demo.mode === "live" && <Probes demo={demo} />}
    </>
  );
}

export function ConfirmCard({ demo }: { demo: Demo }) {
  const asking = demo.phase === "confirm" && !demo.busy;
  return (
    <>
      <p className="mt-3 text-body font-medium">The agent is ready to book</p>
      <dl className="mt-4 divide-y border-y text-body">
        <div className="flex justify-between gap-2 py-3">
          <dt className="text-muted-foreground">Hospital</dt>
          <dd className="font-medium">Demo Hospital</dd>
        </div>
        <div className="flex justify-between gap-2 py-3">
          <dt className="text-muted-foreground">Visit</dt>
          <dd className="font-medium">
            {demo.visit &&
              `${demo.visit.department}, ${timeOf(demo.visit.slot)}`}
          </dd>
        </div>
        <div className="flex justify-between gap-2 py-3">
          <dt className="text-muted-foreground">Details shared</dt>
          <dd className="font-medium">Name, date of birth</dd>
        </div>
        <div className="flex justify-between gap-2 py-3">
          <dt className="text-muted-foreground">Agent may book</dt>
          <dd className="font-medium">Once</dd>
        </div>
      </dl>
      {demo.phase === "unconfirmed" ? (
        <p className="mt-auto pt-6 text-body">
          Your two details were shared for the check. Nothing was booked.
        </p>
      ) : (
        <div className="mt-auto pt-5">
          <p className="text-body">
            Sharing your details did not book anything. This does.
          </p>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <Button
              variant="outline"
              className="h-11"
              disabled={!asking}
              onClick={() => demo.confirm(false)}
            >
              Not now
            </Button>
            <Button
              className="h-11"
              disabled={!asking}
              onClick={() => demo.confirm(true)}
            >
              {demo.phase === "booking" ? "Booking" : "Confirm booking"}
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
