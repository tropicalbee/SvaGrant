import { useEffect, useState } from "react";

import { session } from "@/api/browser";
import { Actions } from "@/components/app/actions";
import { LoadingPage } from "@/components/app/loading";
import { Facts, Page, Panel, PanelBody } from "@/components/app/page";
import { codeOf } from "@/live/http";
import { scripted } from "@/scripted/on";

import { Busy, Failed, Note } from "./parts";
import { go, useAnswer, useTitle } from "./use";

// One copy for each visit, however often the screen is drawn.
let making: Promise<void> | null = null;

export default function Start() {
  const title = "You are Meera now";
  useTitle(title);
  const usable = () => Boolean(session.practice()) && !session.expired();
  const [ready, setReady] = useState(usable);
  const [failed, setFailed] = useState<string>();
  const [round, setRound] = useState(0);
  const answer = useAnswer();

  useEffect(() => {
    if (usable()) return setReady(true);
    let gone = false;
    making ??= session.startPractice().finally(() => {
      making = null;
    });
    making.then(
      () => gone || setReady(true),
      (error) => gone || setFailed(codeOf(error)),
    );
    return () => {
      gone = true;
    };
  }, [round]);

  if (
    failed === "DEMO_BUSY" ||
    failed === "RATE_LIMITED" ||
    failed === "NOT_FOUND"
  )
    return <Busy />;
  if (failed)
    return (
      <Failed
        answer={{
          ...answer,
          failed,
          reset: () => {
            setFailed(undefined);
            setRound((n) => n + 1);
          },
        }}
      />
    );
  if (answer.failed) return <Failed answer={answer} />;
  if (!ready)
    return <LoadingPage title="One moment" what="Making your practice copy." />;

  const password = session.practicePassword("meera")!;
  return (
    <Page
      title={title}
      lead="This is your own practice copy. No one else sees what you do in it."
    >
      <Panel>
        <Facts
          items={[
            { label: "You are", value: "Meera Raman" },
            { label: "Practice password", value: password },
          ]}
        />
        <PanelBody className="flex flex-col gap-4 border-t">
          <p>
            We ask for the password when you share details, and sometimes when
            you say yes. We show it again each time.
          </p>
          <Actions
            sending={answer.sending}
            yes={{
              label: "Start",
              onClick: () =>
                answer.run("yes", async () => {
                  await session.signIn("meera", password);
                  go("#/visits");
                }),
            }}
          />
          <Note>
            {scripted
              ? "Everyone here is made up, and the answers come from this page, not from real services. Don’t type your own details. Close the tab and your copy is gone."
              : "Everyone here is made up. Don’t type your own details. Your copy is cleared within a day."}
          </Note>
        </PanelBody>
      </Panel>
    </Page>
  );
}
