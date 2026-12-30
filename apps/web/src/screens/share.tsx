// The question a verifier asks: what it will get, what it will not, and the
// password. Used by the wallet and by the invited person's pass.
import { useEffect, useState } from "react";

import { booking, session } from "@/api/browser";
import { checkConsent, type Claims, type Consent } from "@/api/wallet";
import type { Verifier } from "@/api/wallet";
import { birth, when } from "@/booking/words";
import { codeOf, LiveError } from "@/live/http";

import {
  Failed,
  Gets,
  Password,
  passwordProblem,
  Question,
  Result,
  Values,
} from "./parts";

export function refusedRequest(consent: Consent): boolean {
  try {
    checkConsent(consent, consent.service_id as Verifier);
    return false;
  } catch {
    return true;
  }
}

export function Share({
  consent,
  onShared,
  onRefused,
}: {
  consent: Consent;
  onShared: () => void;
  onRefused: () => Promise<unknown>;
}) {
  const hospital = consent.service_id === "demo-hospital";
  const [claims, setClaims] = useState<Claims>();
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState<string>();
  const [sending, setSending] = useState<"no" | "yes">();
  const [failed, setFailed] = useState<string>();

  useEffect(() => {
    let gone = false;
    booking.wallet.claims().then(
      (found) => gone || setClaims(found),
      (error) => gone || setFailed(codeOf(error)),
    );
    return () => {
      gone = true;
    };
  }, [consent.request_id]);

  // A request that is not the one this screen describes gets no buttons.
  if (refusedRequest(consent))
    return (
      <Result
        icon="warn"
        title="This request does not look right"
        text="Nothing was sent."
        actions={{ yes: { label: "Go to my visits", href: "#/visits" } }}
      />
    );
  if (failed)
    return (
      <Failed
        answer={{ failed, reset: () => setFailed(undefined) }}
        service={consent.service_id as Verifier}
      />
    );

  async function answer(side: "no" | "yes", work: () => Promise<unknown>) {
    if (sending) return;
    setSending(side);
    setProblem(undefined);
    try {
      await work();
    } catch (error) {
      const code = codeOf(error);
      if (code === "AUTHENTICATION_FAILED") setProblem(passwordProblem(code));
      else if (code !== "SWITCHED") setFailed(code);
    }
    setSending(undefined);
  }

  const send = (event: React.FormEvent) => {
    event.preventDefault();
    // Nothing is sent before the values are on screen.
    if (!claims) return;
    if (!password) return setProblem(passwordProblem("EMPTY"));
    void answer("yes", async () => {
      // Stopped in the meantime: nothing at all is sent.
      if (await booking.wallet.sharingStopped())
        throw new LiveError("SHARING_LOCKED");
      await session.reauth(password);
      await booking.wallet.share(consent, consent.service_id as Verifier);
      onShared();
    });
  };

  const deadline = when(consent.expires_at, session.now());
  const values: [string, React.ReactNode][] = [
    ["Your name", claims?.full_name ?? "…"],
    hospital
      ? [
          "Your date of birth",
          claims?.date_of_birth ? birth(claims.date_of_birth) : "…",
        ]
      : ["18 or older", claims?.age_over_18 ? "Yes" : "…"],
  ];
  return (
    <Question
      title={
        hospital
          ? "Demo Hospital asks for your name and date of birth"
          : "The pass desk asks for your name and proof that you are 18 or older"
      }
      lead={
        hospital
          ? `Step 3 of 4. The hospital uses them to register you. Please answer before ${deadline}.`
          : `Please answer before ${deadline}.`
      }
      top={
        <Gets
          title={hospital ? "The hospital will get" : "The pass desk will get"}
          notTitle={
            hospital
              ? "The hospital will not get"
              : "The pass desk will not get"
          }
          not={
            hospital
              ? "Your ID number, address, gender or home state."
              : "Your date of birth, ID number, address, gender or home state."
          }
        >
          <Values items={values} />
        </Gets>
      }
      onSubmit={send}
      field={
        <Password value={password} onChange={setPassword} error={problem} />
      }
      no={{
        label: "No, don’t share",
        onClick: () => void answer("no", onRefused),
      }}
      yes={{ label: "Yes, share these two", type: "submit" }}
      sending={sending}
      note={
        hospital ? (
          "If you say no, nothing is sent and the visit is not booked."
        ) : (
          <>
            The person who asked you can’t see any of this. If you say no,
            nothing is sent and you get no pass.
            <span className="mt-4 block">
              No digital ID? At the hospital, ask the desk if you may go in with
              them.
            </span>
          </>
        )
      }
      links={
        hospital
          ? [
              // Once approved, the gateway takes no other way.
              ...(consent.status === "APPROVED"
                ? []
                : [
                    {
                      label: "No digital ID? Go to the hospital desk",
                      onClick: () =>
                        void answer("yes", async () => {
                          await booking.gateway.chooseDesk(consent.request_id);
                          location.hash = `#/visits/${consent.workflow_id}`;
                        }),
                    },
                  ]),
              { label: "I don’t trust this request", href: "#/wallet/stop" },
            ]
          : undefined
      }
    />
  );
}
