// One interface for the panel: the live run when the backend answers, the
// scripted one when it does not. The mode is chosen once.

import { useEffect, useRef, useState } from "react";

import { present, useStory, type Intent } from "@/story";

import type { createBrowserSession } from "./browser";
import type { LiveSession } from "./client";
import { detectMode, type Mode } from "./mode";
import { initialSnapshot, type Probe } from "./snapshot";

const exampleSlots = ["T09:00:00Z", "T10:00:00Z", "T11:30:00Z"].map(
  (time) => `2030-01-01${time}`,
);

export function useDemo(seen: boolean) {
  const story = useStory();
  const { begin } = story;
  const [mode, setMode] = useState<Mode | "checking">("checking");
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [generation, setGeneration] = useState(0);
  const check = useRef<Promise<Mode> | null>(null);
  const session = useRef<LiveSession | null>(null);
  const create = useRef<typeof createBrowserSession | null>(null);

  useEffect(() => {
    if (!seen) return;
    let mounted = true;
    // "live" is reported only once the client has arrived; if it does not, the
    // page plays the scripted example.
    check.current ??= detectMode(
      (input, init) => fetch(input, init),
      window.location.origin,
    )
      .then(async (found) => {
        if (found === "live")
          create.current = (await import("./browser")).createBrowserSession;
        return found;
      })
      .catch((): Mode => "scripted");
    void check.current.then((found) => {
      if (mounted) setMode(found);
    });
    return () => {
      mounted = false;
    };
  }, [seen]);

  useEffect(() => {
    if (mode === "scripted") begin();
  }, [mode, begin]);

  // Replay, a route change and closing the tab all end the session.
  useEffect(() => {
    if (mode !== "live") return;
    const live = create.current!();
    session.current = live;
    setSnapshot(live.snapshot());
    const off = live.subscribe(setSnapshot);
    const leave = () => void live.dispose();
    // A page restored from the back cache needs a new session.
    const back = (event: PageTransitionEvent) => {
      if (event.persisted) setGeneration((n) => n + 1);
    };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", back);
    return () => {
      off();
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", back);
      void live.dispose();
      session.current = null;
    };
  }, [mode, generation]);

  const isLive = mode === "live";
  const view = isLive
    ? {
        ...present(snapshot.step, snapshot.phase),
        run: generation,
        step: snapshot.step,
        phase: snapshot.phase,
        visit: snapshot.visit,
      }
    : story;

  return {
    mode,
    run: view.run,
    step: view.step,
    phase: view.phase,
    waiting: view.waiting,
    stateOf: view.stateOf,
    link: view.link,
    announcement: view.announcement,
    visit: view.visit,
    slots: isLive ? snapshot.slots : exampleSlots,
    busy: isLive && snapshot.busy,
    notice: isLive ? snapshot.notice : null,
    error: isLive ? snapshot.error : null,
    probes: snapshot.probes,
    outcomeUnknown: isLive && snapshot.outcomeUnknown,
    // The scripted example has no grant to read.
    permission: isLive ? snapshot.permission : { uses: 1, minutes: 15 },
    replay: () => {
      if (isLive) {
        setSnapshot(initialSnapshot);
        setGeneration((n) => n + 1);
      } else if (mode === "scripted") story.replay();
    },
    unlock: (password: string) => session.current?.unlock(password),
    ask: () => session.current?.ask(),
    reauth: (password: string) => session.current?.reauth(password),
    probe: (kind: Probe) => void session.current?.probe(kind),
    permit(yes: boolean) {
      if (isLive) session.current?.permit(yes);
      else if (yes) story.permit();
      else story.stop();
    },
    sendForm(intent: Intent) {
      if (isLive) session.current?.sendForm(intent);
      else story.sendForm(intent);
    },
    allow: (password: string) => {
      if (isLive) session.current?.allow(password);
      else story.approve();
    },
    decline: () => {
      if (isLive) session.current?.decline();
      else story.stop();
    },
    confirm(yes: boolean) {
      if (isLive) session.current?.confirm(yes);
      else if (yes) story.confirm();
      else story.stop();
    },
  };
}

export type Demo = ReturnType<typeof useDemo>;
