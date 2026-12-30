// The staff session of the hospital desk. The token lives in this closure only,
// and ends here after 15 minutes without use, whether or not the hospital can
// be reached (docs/app-contract.md, "Hospital desk").
import { codeOf, createHttp, LiveError, text } from "@/live/http";

export const IDLE_MS = 15 * 60 * 1000;

// The hospital's fixed list (services/hospital/src/visits.ts).
export const departments: Record<string, string> = {
  cardiology: "Cardiology (heart)",
  orthopaedics: "Orthopaedics (bones)",
  general: "General medicine",
  eye: "Eye clinic",
  ent: "Ear, nose and throat",
};
export const departmentName = (id: string) => departments[id] ?? id;

export type DeskState =
  | { status: "out"; reason?: "timed-out" | "signed-out" }
  | { status: "in"; name: string; practice: boolean };

export function createDesk(deps: {
  fetch: typeof fetch;
  origin: string;
  now?: () => number;
}) {
  const http = createHttp(deps.fetch, deps.origin);
  const now = deps.now ?? Date.now;
  let state: DeskState = { status: "out" };
  let token: string | null = null;
  let last = 0;
  // The press (`last`) the hospital has already counted. Requests after it are
  // the page's own repeats and must not keep the session open there.
  let told = 0;
  const listeners = new Set<() => void>();

  function set(next: DeskState) {
    state = next;
    listeners.forEach((listener) => listener());
  }

  const open = (secret: string, name: string, practice: boolean) => {
    token = secret;
    last = told = now();
    set({ status: "in", name, practice });
  };

  // The screen is cleared first; the hospital is told when it can be.
  async function end(reason: "timed-out" | "signed-out") {
    const old = token;
    token = null;
    set({ status: "out", reason });
    if (old)
      await http
        .send("hospital", "/staff/sessions/current", {
          method: "DELETE",
          expect: 204,
          keepalive: true,
          headers: { authorization: `Bearer ${old}` },
        })
        .catch(() => {});
  }

  function check() {
    if (token && now() - last >= IDLE_MS) void end("timed-out");
  }

  async function call(path: string, body?: object) {
    check();
    const mine = token;
    if (!mine) throw new LiveError("SESSION_ENDED");
    const use = last;
    try {
      const value = await http.send("hospital", path, {
        body,
        headers: {
          authorization: `Bearer ${mine}`,
          ...(use === told ? { "x-unattended": "1" } : {}),
        },
      });
      if (mine !== token) throw new LiveError("SWITCHED");
      if (path !== "/staff/desk") told = Math.max(told, use);
      return value;
    } catch (error) {
      if (mine !== token) throw new LiveError("SWITCHED");
      if (["SESSION_ENDED", "UNAUTHENTICATED"].includes(codeOf(error))) {
        void end("timed-out");
        throw new LiveError("SESSION_ENDED");
      }
      throw error;
    }
  }

  return {
    state: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async signIn(staffName: string, password: string) {
      const made = await http.send("hospital", "/staff/sessions", {
        body: { staff_name: staffName, password },
        expect: 201,
      });
      open(text(made, "token"), text(made, "name"), false);
    },
    /** A desk over one practice calendar; the gateway made its token. */
    openPractice: (secret: string) => open(secret, "Practice desk", true),
    signOut: () => end("signed-out"),
    /** Back to the plain sign-in form. */
    again: () => set({ status: "out" }),
    check,
    /** Someone pressed or typed: the 15 minutes start again. */
    used: () => {
      check();
      if (token) last = now();
    },
    get: (path: string) => call(path),
    post: (path: string, body: object) => call(path, body),
  };
}
