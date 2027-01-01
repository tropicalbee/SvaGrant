import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { shown } from "@/api/visible";
import { codeOf, type LiveError } from "@/live/http";
import { scripted } from "@/scripted/on";

export function useTitle(title: string) {
  useEffect(() => {
    document.title = `${title} - SvaGrant`;
  }, [title]);
}

const SLOW_MS = 7000;

// Asks the server again and again: another tab, the hospital or the AI agent
// may have moved things on. Data once shown stays when a later ask fails.
export function useLoad<T>(load: () => Promise<T>, key: string, every = 5000) {
  const [state, setState] = useState<{
    key: string;
    data?: T;
    error?: string;
  }>({ key });
  const [slow, setSlow] = useState(false);
  const [round, setRound] = useState(0);
  const ask = useRef(load);
  const waiting = useRef<(() => void)[]>([]);
  ask.current = load;

  useEffect(() => {
    let gone = false;
    let timer: ReturnType<typeof setTimeout>;
    const late = setTimeout(() => setSlow(true), SLOW_MS);
    setSlow(false);
    const next = async () => {
      // A hidden page asks nothing.
      await shown();
      if (gone) return;
      // The scripted demo answers from the page itself: nothing to spare.
      let wait = scripted ? 1000 : every;
      try {
        const data = await ask.current();
        if (gone) return;
        setState({ key, data });
      } catch (error) {
        if (gone) return;
        const code = codeOf(error);
        // Too many requests: leave the server alone for a while.
        if (code === "RATE_LIMITED")
          wait = ((error as LiveError).retryAfter ?? 30) * 1000;
        else if (code !== "SWITCHED")
          setState((old) => ({
            key,
            data: old.key === key ? old.data : undefined,
            error: code,
          }));
        if (code === "GUEST_ENDED" || code === "SIGNED_OUT") return;
      } finally {
        if (!gone) waiting.current.splice(0).forEach((done) => done());
      }
      timer = setTimeout(() => void next(), wait);
    };
    void next();
    return () => {
      gone = true;
      clearTimeout(timer);
      clearTimeout(late);
    };
  }, [key, every, round]);

  const current = state.key === key ? state : { key, data: undefined };
  return {
    data: current.data,
    error: "error" in current ? current.error : undefined,
    slow,
    /** Done when the new data, or the failure, is there. */
    reload: () =>
      new Promise<void>((done) => {
        waiting.current.push(done);
        setRound((n) => n + 1);
      }),
  };
}

export type Side = "no" | "yes";

// A pressed answer cannot be pressed twice. When the password check is too
// old, the answer waits until it has been typed again.
export function useAnswer() {
  const [sending, setSending] = useState<Side>();
  const [failed, setFailed] = useState<string>();
  const [waiting, setWaiting] = useState<{
    side: Side;
    work: () => Promise<unknown>;
  }>();
  const busy = useRef(false);

  async function run(side: Side, work: () => Promise<unknown>) {
    if (busy.current) return;
    busy.current = true;
    setSending(side);
    setFailed(undefined);
    try {
      await work();
      setWaiting(undefined);
    } catch (error) {
      const code = codeOf(error);
      if (code === "REAUTH_REQUIRED") setWaiting({ side, work });
      else if (code !== "SWITCHED") setFailed(code);
    } finally {
      busy.current = false;
      setSending(undefined);
    }
  }

  return {
    sending,
    failed,
    waiting,
    run,
    reset: () => {
      setFailed(undefined);
      setWaiting(undefined);
    },
  };
}

export type Answering = ReturnType<typeof useAnswer>;

export function useNarrow() {
  const query = "(max-width: 379px)";
  return useSyncExternalStore(
    (onChange) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

export const go = (hash: string) => {
  location.hash = hash;
};
