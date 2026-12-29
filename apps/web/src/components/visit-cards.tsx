import { useState } from "react";
import { EyeOff } from "lucide-react";

import { Notice } from "@/components/password-form";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { Demo } from "@/live/use-demo";

const departments = ["Cardiology", "General medicine", "Orthopaedics"];
const field =
  "mt-2 h-11 w-full rounded-md border border-input bg-card px-2.5 text-body outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring disabled:text-muted-foreground";

export const timeOf = (slot: string) => slot.slice(11, 16);

export function PermissionCard({ demo }: { demo: Demo }) {
  const asking = demo.phase === "permission" && !demo.busy;
  const grant = demo.permission;
  return (
    <>
      <p className="mt-3 text-body font-medium">
        The agent asks to book one visit
      </p>
      <dl className="mt-4 divide-y border-y text-body">
        <div className="flex justify-between gap-2 py-3">
          <dt className="text-muted-foreground">Hospital</dt>
          <dd className="font-medium">Demo Hospital</dd>
        </div>
        <div className="flex justify-between gap-2 py-3">
          <dt className="text-muted-foreground">How often</dt>
          <dd className="font-medium">
            {!grant
              ? "Not yet asked"
              : grant.uses === 1
                ? "Once"
                : `${grant.uses} times`}
          </dd>
        </div>
        <div className="flex justify-between gap-2 py-3">
          <dt className="text-muted-foreground">How long</dt>
          <dd className="font-medium">
            {!grant
              ? "Not yet asked"
              : `${grant.minutes} ${grant.minutes === 1 ? "minute" : "minutes"}`}
          </dd>
        </div>
      </dl>
      {demo.phase === "unpermitted" ? (
        <p className="mt-auto pt-6 text-body">
          You said not now. Nothing was booked.
        </p>
      ) : (
        <div className="mt-auto grid grid-cols-2 gap-2 pt-5">
          <Button
            variant="outline"
            className="h-11"
            disabled={!asking}
            onClick={() => demo.permit(false)}
          >
            Not now
          </Button>
          <Button
            className="h-11"
            disabled={!asking}
            onClick={() => demo.permit(true)}
          >
            Allow one booking
          </Button>
        </div>
      )}
    </>
  );
}

export function VisitForm({ demo }: { demo: Demo }) {
  const [department, setDepartment] = useState(departments[0]!);
  const [chosen, setChosen] = useState("");
  const [reason, setReason] = useState("");
  // A time that was taken leaves the list: fall back to the first free one.
  const slot = demo.slots.includes(chosen) ? chosen : (demo.slots[0] ?? "");
  const open = demo.phase === "form" && !demo.busy;

  return (
    <form
      className="mt-3 flex flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        if (open && slot) demo.sendForm({ department, slot, reason });
      }}
    >
      <p className="text-body font-medium">What is the visit for?</p>
      <p className="mt-1 flex items-center gap-2 text-body text-muted-foreground">
        <EyeOff className="size-4" aria-hidden="true" />
        The agent never sees this.
      </p>
      <label htmlFor="department" className="mt-4 text-body font-medium">
        Department
      </label>
      <select
        id="department"
        className={field}
        value={department}
        disabled={!open}
        onChange={(e) => setDepartment(e.target.value)}
      >
        {departments.map((name) => (
          <option key={name}>{name}</option>
        ))}
      </select>
      <label htmlFor="slot" className="mt-3 text-body font-medium">
        Time
      </label>
      <select
        id="slot"
        className={field}
        value={slot}
        disabled={!open}
        onChange={(e) => setChosen(e.target.value)}
      >
        {demo.slots.map((value) => (
          <option key={value} value={value}>
            {timeOf(value)}
          </option>
        ))}
      </select>
      <label htmlFor="reason" className="mt-3 text-body font-medium">
        Reason (optional)
      </label>
      <Input
        id="reason"
        className="mt-2 h-11"
        autoComplete="off"
        maxLength={256}
        value={reason}
        disabled={!open}
        onChange={(e) => setReason(e.target.value)}
      />
      <div className="mt-2">
        <Notice code={demo.notice} />
      </div>
      <Button type="submit" className="mt-auto h-11" disabled={!open || !slot}>
        Send to the hospital
      </Button>
    </form>
  );
}
