// A link from someone who wants company. The token was taken out of the address
// before this screen was drawn, and is never stored.
import { useEffect, useState } from "react";

import { booking, session } from "@/api/browser";
import { LoadingPage } from "@/components/app/loading";
import { codeOf } from "@/live/http";
import {
  forgetInvitation,
  forgetTara,
  invitationToken,
  wantsTara,
} from "@/route";

import { LinkEnded, SaidNo } from "./guest";
import { OpenWallet } from "./open";
import { CopyEnded, Failed, Question, Result } from "./parts";
import { go, useAnswer } from "./use";

type Step = "asked" | "sign-in" | "said-no" | "ended";

export default function Join() {
  const [step, setStep] = useState<Step>("asked");
  const [who, setWho] = useState(session.who);
  const answer = useAnswer();
  const token = invitationToken();
  // Sent here by the owner's own practice copy, to be the invited person.
  const [asTara] = useState(wantsTara);

  useEffect(() => {
    if (!asTara || !session.practice()) return;
    forgetTara();
    void answer.run("yes", async () => {
      await session.signIn("tara", session.practicePassword("tara")!);
      setWho("tara");
    });
  }, []);

  // After a reload the token is gone: an accepted pass is found under Visits.
  useEffect(() => {
    if (!token && session.who() === "tara") go("#/visits");
  }, [token]);

  if (session.expired()) return <CopyEnded />;
  if (answer.failed) return <Failed answer={answer} />;
  if (step === "said-no") return <SaidNo untold signedIn={who !== null} />;
  if (step === "ended" || (!token && who !== "tara")) return <LinkEnded />;
  if (!token)
    return <LoadingPage title="One moment" what="Loading your visits." />;
  if (!session.practice())
    return (
      <Result
        icon="no"
        title="Open this link where your practice copy is"
        text="This browser has no practice copy, so there is no one to sign in as. Nothing was sent."
        note="Open the link on the phone or computer that made it."
        actions={{ yes: { label: "Start a new one", href: "#/start" } }}
      />
    );

  if (asTara && who !== "tara")
    return <LoadingPage title="One moment" what="Opening the link as Tara." />;

  const accept = async () => {
    try {
      const workflow = await booking.gateway.accept(token);
      forgetInvitation();
      go(`#/visits/${workflow}`);
    } catch (error) {
      if (!["NOT_FOUND", "CONFLICT"].includes(codeOf(error))) throw error;
      forgetInvitation();
      setStep("ended");
    }
  };

  if (step === "sign-in")
    return (
      <OpenWallet
        only="tara"
        back={() => setStep("asked")}
        done={() => {
          setWho("tara");
          void answer.run("yes", accept);
          setStep("asked");
        }}
      />
    );

  if (who === "meera")
    return (
      <Question
        title="This link is not for you, Meera"
        lead="It is for the person coming with you."
        top={
          <p className="px-4 pt-5 min-[760px]:px-6 min-[760px]:pt-6">
            Are they using this phone too? Then they open their own wallet here.
            Yours is locked first. If they have their own phone, send them the
            link.
          </p>
        }
        no={{ label: "Go to my visits", href: "#/visits" }}
        yes={{
          label: "Switch to another person",
          onClick: () =>
            answer.run("yes", async () => {
              await session.signOut();
              setWho(null);
              setStep("sign-in");
            }),
        }}
        sending={answer.sending}
      />
    );

  return (
    <Question
      title="Someone asked you to come with them to Demo Hospital"
      lead="You need a pass to go in with them. It takes a few minutes."
      top={
        <p className="px-4 pt-5 min-[760px]:px-6 min-[760px]:pt-6">
          The pass desk asks for your name and for proof that you are 18 or
          older. You see each question before anything is sent. You need a
          digital ID.
        </p>
      }
      no={{
        label: "No, thanks",
        onClick: () => {
          // Nothing is sent: the link simply stays unused.
          forgetInvitation();
          setStep("said-no");
        },
      }}
      yes={{
        label: "Yes, get my pass",
        onClick: () => {
          if (who === "tara") void answer.run("yes", accept);
          else setStep("sign-in");
        },
      }}
      sending={answer.sending}
      note="We can’t show their name, to keep their visit private. Not sure who it is? Call them first."
    />
  );
}
