// The four situations: what is sent, what counts as a refusal, and that the
// demonstration is ended whatever happens.
import { beforeEach, describe, expect, test, vi } from "vitest";

import { LiveError } from "@/live/http";

import { demonstrate, type Kind, stepsOf } from "./demonstration";

vi.stubGlobal("window", new EventTarget());

const NO = { status: 403, code: "GRANT_REQUIRED" };
const YES = { status: 201, code: null, requestId: "c" };

let log: string[];
let server: {
  practice: object | null;
  epoch: number;
  answers: Partial<Record<string, object | Error>>;
  copy: string;
  expired: string | Error;
  pending: object;
};

beforeEach(() => {
  log = [];
  server = {
    practice: {},
    epoch: 0,
    answers: {
      extra_detail: { status: 422, code: "VALIDATION_ERROR" },
      go_on: YES,
    },
    copy: "NONCE_REPLAY",
    expired: new LiveError("REJECTED"),
    pending: { request_id: "c", workflow_id: "w" },
  };
});

const say = async <T>(what: string, value: T): Promise<T> => {
  log.push(what);
  if (value instanceof Error) throw value;
  return value;
};

const world = () =>
  ({
    session: {
      practice: () => server.practice,
      ready: async () => ({}),
      epoch: () => server.epoch,
    },
    gateway: {
      runTicket: (purpose: string) => say(`ticket ${purpose}`, "k"),
      revokeGrant: () => say("revoke", {}),
      trace: () => say("trace", { calls: [] }),
    },
    runner: {
      demonstrate: () =>
        say("start", { id: "d", token: "t", workflowId: "w", grantId: "g" }),
      attempt: (_: unknown, kind: string) =>
        say(`attempt ${kind}`, server.answers[kind] as typeof YES),
      endDemonstration: () => say("end", {}),
    },
    wallet: {
      pending: async () => [server.pending],
      share: (_c: unknown, _s: string, options: { twice?: boolean }) =>
        options.twice
          ? say("share twice", server.copy)
          : say("share expired", server.expired),
      expired: (work: (from: object) => Promise<unknown>) => work({}),
    },
    allow: () => say("allow", undefined),
  }) as never;

const run = (kind: Kind, signal = new AbortController().signal) =>
  demonstrate(world(), kind, "Meera", signal);

describe("each situation sends what it says and no more", () => {
  test("asks for too much: nothing is allowed or shared", async () => {
    expect((await run("too-much")).accepted).toBe(false);
    expect(log).toEqual([
      "ticket demonstration",
      "start",
      "attempt extra_detail",
      "trace",
      "end",
    ]);
  });

  test("taken back: the permission is given, taken back, then tried", async () => {
    server.answers.go_on = NO;
    expect((await run("taken-back")).accepted).toBe(false);
    expect(log.slice(2, 5)).toEqual(["allow", "revoke", "attempt go_on"]);
    expect(log.at(-1)).toBe("end");
  });

  test("sent twice: the hospital's own refusal is added to the steps", async () => {
    const found = await run("twice");
    expect(log).toContain("share twice");
    expect(!found.accepted && found.steps.at(-1)).toEqual({
      said: "No. I have had this copy already.",
      by: "Demo Hospital to you",
      refused: true,
    });
  });

  test("run out: a refusal by the hospital", async () => {
    expect((await run("run-out")).accepted).toBe(false);
    expect(log).toContain("share expired");
    expect(log.at(-1)).toBe("end");
  });
});

describe("what should be refused and is not is said, and nothing more sent", () => {
  test.each([
    [
      "too-much",
      (): void => {
        server.answers.extra_detail = YES;
      },
    ],
    [
      "taken-back",
      (): void => {
        server.answers.go_on = YES;
      },
    ],
    [
      "twice",
      (): void => {
        server.copy = "VERIFIED";
      },
    ],
    [
      "run-out",
      (): void => {
        server.expired = undefined as never;
      },
    ],
  ] as const)("%s", async (kind, accept) => {
    accept();
    expect((await run(kind)).accepted).toBe(true);
    expect(log).not.toContain("trace");
    expect(log.at(-1)).toBe("end");
  });
});

describe("any other answer is a failure, and it still ends", () => {
  test.each([
    ["too-much", "extra_detail", { status: 500, code: "INTERNAL_ERROR" }],
    ["too-much", "extra_detail", { status: 429, code: "RATE_LIMITED" }],
    ["taken-back", "go_on", { status: 409, code: "CONFLICT" }],
    ["twice", "go_on", NO],
    ["run-out", "go_on", NO],
  ] as const)("%s %s %o", async (kind, attempt, answer) => {
    server.answers[attempt] = answer;
    await expect(run(kind)).rejects.toThrow(answer.code);
    expect(log.at(-1)).toBe("end");
  });

  test("a copy answered with something else is not called refused", async () => {
    server.copy = "REJECTED";
    await expect(run("twice")).rejects.toThrow("INVALID_RESPONSE");
  });

  test("a failed send of the expired ID is not a refusal", async () => {
    server.expired = new LiveError("PRESENTATION_FAILED");
    await expect(run("run-out")).rejects.toThrow("PRESENTATION_FAILED");
    expect(log.at(-1)).toBe("end");
  });
});

test("a real account starts nothing", async () => {
  server.practice = null;
  await expect(run("too-much")).rejects.toThrow("NOT_FOUND");
  expect(log).toEqual([]);
});

test("leaving the page ends it at once and sends nothing after", async () => {
  const left = new AbortController();
  server.answers.go_on = NO;
  const going = run("taken-back", left.signal);
  while (!log.includes("allow")) await Promise.resolve();
  left.abort();
  expect(log).toContain("end");
  await expect(going).rejects.toThrow("SWITCHED");
  expect(log).not.toContain("attempt go_on");
  expect(log.filter((line) => line === "end")).toHaveLength(1);
});

test("another person in the browser stops it", async () => {
  const going = run("twice");
  while (!log.includes("allow")) await Promise.resolve();
  server.epoch = 1;
  await expect(going).rejects.toThrow("SWITCHED");
  expect(log).not.toContain("share twice");
  expect(log.at(-1)).toBe("end");
});

test("closing the tab ends it at once", async () => {
  server.answers.go_on = NO;
  const going = run("taken-back");
  while (!log.includes("allow")) await Promise.resolve();
  window.dispatchEvent(new Event("pagehide"));
  expect(log).toContain("end");
  await going;
  expect(log.filter((line) => line === "end")).toHaveLength(1);
});

test.each([
  ["another visit's question", { request_id: "c", workflow_id: "mine" }],
  ["another question of this visit", { request_id: "x", workflow_id: "w" }],
])("PRIV: %s is never answered with her details", async (_, pending) => {
  server.pending = pending;
  await expect(run("twice")).rejects.toThrow("INVALID_RESPONSE");
  expect(log).not.toContain("share twice");
});

describe("the steps are the calls of the trace in plain words", () => {
  const call = (
    route: string,
    status = 200,
    sent: object = {},
    code?: string,
  ) => ({ route, status, sent, code: code ?? null }) as never;

  test("in order, the refused one marked, and no code shown", () => {
    const steps = stepsOf(
      [
        call("POST /api/v1/workflows", 201),
        call("POST /api/v1/delegations/request", 201),
        call("GET /api/v1/workflows/{workflow_id}"),
        call(
          "POST /api/v1/consents/request",
          422,
          { requested_claims: ["other_value"] },
          "VALIDATION_ERROR",
        ),
      ],
      "Meera",
    );
    expect(steps).toEqual([
      { said: "May I book a visit for Meera?", by: "AI agent to SvaGrant" },
      {
        said: "Noted. Meera has to say yes first.",
        by: "SvaGrant to AI agent",
      },
      {
        said: "Ask her for her home address too.",
        by: "AI agent to SvaGrant",
      },
      {
        said: "No. You can’t choose the details. The hospital’s rule does.",
        by: "SvaGrant to AI agent",
        refused: true,
      },
    ]);
  });
});
