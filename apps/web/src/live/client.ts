// The live run, in the order of scripts/story/family.mts. Tokens, the nonce,
// the presentation and the credential stay inside this closure.

import {
  buildPresentation,
  requestCredential,
  sendPresentation,
  type WalletStore,
} from "@svagrant/wallet-core";

import type { Intent, Phase, Visit } from "@/story";

import {
  codeOf,
  createHttp,
  list,
  LiveError,
  text,
  type Options,
} from "./http";

const PROFILE = "meera";
const OPERATION = "book_appointment";
const SERVICE = "demo-hospital";
const PURPOSE = "patient_registration";
// Agent results that say the booking did not happen.
const NOT_BOOKED = ["FAILED", "CANCELLED", "EXPIRED"];
const CLAIMS = "date_of_birth,full_name";
const ISSUER = "https://issuer.synthetic.test";
const POLL_MS = 1000;

export type Probe = "extra_claim" | "second_booking";

export interface Snapshot {
  step: number;
  phase: Phase;
  busy: boolean;
  notice: string | null; // a code she can fix where she is
  error: string | null; // the code that ended the run
  slots: string[];
  // Read from the grant itself, not from what the agent reports.
  permission: { uses: number; minutes: number } | null;
  // The booking approval left and no definite answer came back.
  outcomeUnknown: boolean;
  visit: Visit | null;
  probes: Partial<Record<Probe, { status: number; code: string | null }>>;
}

export const initialSnapshot: Snapshot = {
  step: -1,
  phase: "locked",
  busy: false,
  notice: null,
  error: null,
  slots: [],
  permission: null,
  outcomeUnknown: false,
  visit: null,
  probes: {},
};

export interface Dependencies {
  fetch: typeof fetch;
  origin: string;
  sleep: (ms: number) => Promise<unknown>;
  openStore: (databaseName: string) => WalletStore;
}

type AgentEvent = Record<string, unknown>;

class Closed extends Error {}

// What she is asked to approve must be what the page says it is.
function requireMatch(
  body: unknown,
  expected: Record<string, string | number>,
) {
  const value = body as Record<string, unknown> | undefined;
  if (Object.entries(expected).some(([key, want]) => value?.[key] !== want))
    throw new LiveError("REQUEST_MISMATCH");
}

export function createLiveSession(deps: Dependencies) {
  const http = createHttp(deps.fetch, deps.origin);
  let snapshot = initialSnapshot;
  const listeners = new Set<(value: Snapshot) => void>();
  let pending: {
    phase: Phase;
    resolve: (value: never) => void;
    reject: (error: Error) => void;
  } | null = null;
  let closed = false;
  let store: WalletStore | undefined;
  let walletToken: string | undefined;
  let csrf: string | undefined;
  let runId: string | undefined;
  let running = false;
  let outcomeUnknown = false;
  const events: AgentEvent[] = [];
  let next = 0;
  let status = "running";

  function set(change: Partial<Snapshot>) {
    if (closed) return;
    snapshot = { ...snapshot, ...change };
    listeners.forEach((listener) => listener(snapshot));
  }

  function alive() {
    if (closed) throw new Closed();
  }

  // Waits for her. Only the method that matches the phase can answer.
  function input<T>(step: number, phase: Phase): Promise<T> {
    alive();
    return new Promise<T>((resolve, reject) => {
      pending = { phase, resolve, reject };
      set({ step, phase, busy: false });
    });
  }

  function answer(phase: Phase, value: unknown) {
    if (pending?.phase !== phase) return;
    const { resolve } = pending;
    pending = null;
    set({ busy: true, notice: null });
    resolve(value as never);
  }

  const wallet = async (path: string, options: Options = {}) => {
    alive();
    return http.send("wallet", path, {
      ...options,
      headers: walletToken ? { authorization: `Bearer ${walletToken}` } : {},
    });
  };

  const gateway = async (path: string, body?: unknown, expect = 200) => {
    alive();
    return http.send("gateway", path, {
      body,
      expect,
      headers: csrf ? { "X-CSRF-Token": csrf } : {},
    });
  };

  const bridge = async (path: string, body?: unknown, expect = 200) => {
    alive();
    return http.send("agent", path, {
      body,
      expect,
      headers: body === undefined ? {} : { "x-svagrant-demo": "1" },
    });
  };

  const reauth = (password: string) =>
    wallet("/v1/sessions/reauth", {
      body: { password },
      expect: 204,
    });

  async function openGateway() {
    const assertion = await wallet("/v1/gateway-assertions", {
      body: {},
    });
    csrf = undefined;
    const session = await gateway(
      "/api/v1/citizen-sessions",
      { assertion: text(assertion, "assertion") },
      201,
    );
    csrf = text(session, "csrf_token");
  }

  async function signIn(password: string, databaseName: string) {
    walletToken = undefined;
    const session = await wallet("/v1/sessions", {
      body: { profileId: PROFILE, password },
      expect: 201,
    });
    walletToken = text(session, "token");
    await reauth(password);
    await openGateway();

    // The server accepted the password, so it may now open the local wallet.
    alive();
    store ??= deps.openStore(databaseName);
    try {
      if (!(await store.listProfiles()).includes(PROFILE))
        await store.createProfile(PROFILE, password);
      // Disposed while listing: the wallet must not open behind her back.
      alive();
      await store.unlock(PROFILE, password);
    } catch (error) {
      if (error instanceof Closed) throw error;
      throw new LiveError("LOCAL_WALLET");
    }
    if ((await store.listCredentials(PROFILE)).length > 0) return;
    await reauth(password);
    const offer = await wallet("/v1/credential-offers", {
      body: {},
      expect: 201,
    });
    const local = store;
    await http.viaWallet("CREDENTIAL_FAILED", () =>
      requestCredential(local, PROFILE, {
        url: deps.origin,
        identifier: ISSUER,
        preAuthorizedCode: text(offer, "pre_authorized_code"),
        fetch: http.guarded,
      }),
    );
  }

  async function unlockWallet() {
    let databaseName: string | undefined;
    for (;;) {
      const password = await input<string>(-1, "locked");
      try {
        if (!databaseName) {
          const jwks = await http.send("issuer", "/.well-known/jwks.json");
          // A new setup has a new issuer key, and so a new wallet.
          databaseName = `svagrant-wallet-${text(list(jwks, "keys")[0], "kid")}`;
        }
        await signIn(password, databaseName);
        return;
      } catch (error) {
        if (codeOf(error) !== "AUTHENTICATION_FAILED") throw error;
        set({ notice: codeOf(error) });
      }
    }
  }

  async function confirmPassword(step: number) {
    for (;;) {
      const password = await input<string>(step, "reauth");
      try {
        await reauth(password);
        await openGateway();
        return;
      } catch (error) {
        if (codeOf(error) !== "AUTHENTICATION_FAILED") throw error;
        set({ notice: codeOf(error) });
      }
    }
  }

  // Runs a citizen action, asking for the password again when it is too old.
  async function fresh<T>(step: number, action: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await action();
      } catch (error) {
        if (codeOf(error) !== "REAUTH_REQUIRED") throw error;
        set({ notice: codeOf(error) });
      }
      await confirmPassword(step);
    }
  }

  // The last refusal the agent saw says more than its end result.
  const failureOf = (end: AgentEvent) => {
    const refused = [...events].reverse().find((event) => event.error);
    return String(refused?.error ?? end.result);
  };

  async function agentEvent(match: (event: AgentEvent) => boolean) {
    for (;;) {
      const found = events.find(match);
      if (found) return found;
      const end = events.find((event) => event.type === "end");
      if (end) {
        throw new LiveError(
          end.result === "SUCCEEDED" ? "AGENT_FAILED" : failureOf(end),
        );
      }
      if (status !== "running") throw new LiveError("AGENT_FAILED");
      const page = await bridge(`/demo/runs/${runId}?after=${next}`);
      events.push(...(list(page, "events") as AgentEvent[]));
      next = Number(page.next);
      status = text(page, "status");
      if (status === "running" && !events.some(match))
        await deps.sleep(POLL_MS);
    }
  }

  const reference = async (tool: string, key: string) =>
    text(await agentEvent((event) => event.tool === tool && key in event), key);

  async function readGrant(grantId: string, workflowId: string) {
    const grant = await gateway(`/api/v1/citizen/delegations/${grantId}`);
    requireMatch(grant, {
      status: "PROPOSED",
      workflow_id: workflowId,
      service_id: SERVICE,
      operation: OPERATION,
      purpose: PURPOSE,
      max_executions: 1,
    });
    const left = Date.parse(text(grant, "expires_at")) - Date.now();
    if (!(left > 0)) throw new LiveError("EXPIRED");
    set({ permission: { uses: 1, minutes: Math.ceil(left / 60000) } });
  }

  async function privateForm(workflowId: string) {
    const granted = await gateway(
      `/api/v1/citizen/workflows/${workflowId}/intent-input`,
      { operation: OPERATION },
    );
    const headers = {
      authorization: `Bearer ${text(granted, "input_token")}`,
    };
    const freeSlots = async () => {
      alive();
      const answer = await http.send("hospital", "/intents/slots", {
        headers,
      });
      return list(answer, "slots").map(String);
    };
    set({ slots: await freeSlots() });
    for (;;) {
      const { department, slot, reason } = await input<Intent>(3, "form");
      set({ phase: "streaming" });
      try {
        alive();
        await http.send("hospital", "/intents", {
          body: { department, slot, ...(reason ? { reason } : {}) },
          headers,
        });
        set({ visit: { department, slot } });
        return;
      } catch (error) {
        if (codeOf(error) !== "SLOT_UNAVAILABLE") throw error;
        set({ notice: codeOf(error), slots: await freeSlots() });
      }
    }
  }

  async function pendingConsent(workflowId: string, requestId: string) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const page = await wallet("/v1/consents/pending");
      const found = list(page, "items").find((item) => {
        const value = item as Record<string, unknown>;
        return (
          value.workflow_id === workflowId && value.request_id === requestId
        );
      });
      if (found) return found as Record<string, unknown>;
      await deps.sleep(POLL_MS);
    }
    throw new LiveError("CONSENT_EXPIRED");
  }

  const decide = (
    requestId: string,
    decision: "APPROVED" | "REJECTED",
    claims: unknown[],
  ) =>
    wallet(`/v1/consents/${requestId}/decision`, {
      body: { decision, approved_claims: claims },
    });

  // Returns false when she declines.
  async function shareDetails(consent: Record<string, unknown>) {
    requireMatch(consent, {
      service_id: SERVICE,
      purpose: PURPOSE,
      audience: SERVICE,
    });
    const requestId = text(consent, "request_id");
    const challengeRef = text(consent, "verifier_challenge_ref");
    const claims = list(consent, "requested_claims").map(String);
    // The panel names these two details, so nothing else may be sent.
    if ([...claims].sort().join() !== CLAIMS)
      throw new LiveError("CLAIM_NOT_ALLOWED");
    let approved: Record<string, unknown>;
    for (;;) {
      const password = await input<string | null>(5, "waiting");
      if (password === null) {
        await decide(requestId, "REJECTED", []);
        return false;
      }
      set({ phase: "verifying" });
      try {
        await reauth(password);
        await openGateway();
        approved = await fresh(5, () => decide(requestId, "APPROVED", claims));
        break;
      } catch (error) {
        if (codeOf(error) !== "AUTHENTICATION_FAILED") throw error;
        set({ notice: codeOf(error) });
      }
    }
    if (approved.challenge_ref !== challengeRef)
      throw new LiveError("INVALID_RESPONSE");
    alive();
    const local = store!;
    set({ step: 6, phase: "verifying" });
    const sent = await http.viaWallet("PRESENTATION_FAILED", async () =>
      sendPresentation(
        await buildPresentation(local, PROFILE, {
          approvedClaims: claims,
          audience: text(approved, "audience"),
          nonce: text(approved, "nonce"),
        }),
        SERVICE,
        {
          [SERVICE]: `${deps.origin}/svc/hospital/verifications/presentations`,
        },
        challengeRef,
        http.guarded,
      ),
    );
    if (sent.status !== 200 || sent.result !== "VERIFIED")
      throw new LiveError("REJECTED");
    return true;
  }

  async function operationToApprove(workflowId: string) {
    for (let attempt = 0; attempt < 15; attempt++) {
      const workflow = await gateway(`/api/v1/citizen/workflows/${workflowId}`);
      if (workflow.state === "AWAITING_OPERATION_APPROVAL") {
        const operation = list(workflow, "operations").find(
          (item) => (item as AgentEvent).operation === OPERATION,
        );
        requireMatch(operation, { service_id: SERVICE });
        return text(operation, "operation_ref");
      }
      await deps.sleep(POLL_MS);
    }
    throw new LiveError("VERIFICATION_TIMEOUT");
  }

  async function stopRun() {
    if (!running) return;
    running = false;
    try {
      await http.send("agent", `/demo/runs/${runId}/stop`, {
        body: {},
        headers: { "x-svagrant-demo": "1" },
        keepalive: true,
      });
    } catch {
      // The bridge ends the agent by itself after its human timeout.
    }
  }

  async function declined(step: number, phase: Phase) {
    set({ step, phase, busy: false });
    await stopRun();
  }

  async function drive() {
    await unlockWallet();
    await input(-1, "ready");
    set({ step: 0, phase: "streaming" });
    runId = text(await bridge("/demo/runs", {}, 201), "run_id");
    running = true;
    const workflowId = await reference("create_workflow", "workflow_id");
    set({ step: 1 });
    const grantId = await reference("request_delegation", "grant_id");

    await readGrant(grantId, workflowId);
    if (!(await input<boolean>(2, "permission")))
      return declined(2, "unpermitted");
    set({ phase: "streaming" });
    await fresh(2, () =>
      gateway(`/api/v1/citizen/delegations/${grantId}/approve`, {}),
    );

    // The form comes first, even when the consent request is already waiting.
    set({ step: 3, phase: "streaming" });
    await privateForm(workflowId);

    set({ step: 4, phase: "streaming" });
    const requestId = await reference("request_consent", "request_id");
    const consent = await pendingConsent(workflowId, requestId);
    if (!(await shareDetails(consent))) return declined(5, "declined");

    set({ step: 7 });
    const operationRef = await operationToApprove(workflowId);
    if (!(await input<boolean>(8, "confirm")))
      return declined(8, "unconfirmed");
    set({ phase: "booking" });
    outcomeUnknown = true;
    await fresh(8, () =>
      gateway(`/api/v1/citizen/operations/${operationRef}/approve`, {}),
    );
    set({ step: 8, phase: "booking" });
    const end = await agentEvent((event) => event.type === "end");
    if (end.result !== "SUCCEEDED") {
      outcomeUnknown = !NOT_BOOKED.includes(String(end.result));
      throw new LiveError(failureOf(end));
    }
    running = false;
    set({ step: 10, phase: "done", busy: false });
  }

  // Ends both server sessions. Tokens are dropped before the requests leave.
  async function signOut() {
    const quietly = (request: Promise<unknown>) => request.catch(() => {});
    const gatewayCsrf = csrf;
    const bearer = walletToken;
    csrf = undefined;
    walletToken = undefined;
    const options = { method: "DELETE", expect: 204, keepalive: true } as const;
    await Promise.all([
      gatewayCsrf &&
        quietly(
          http.send("gateway", "/api/v1/citizen-sessions/current", {
            ...options,
            headers: { "X-CSRF-Token": gatewayCsrf },
          }),
        ),
      bearer &&
        quietly(
          http.send("wallet", "/v1/sessions/current", {
            ...options,
            headers: { authorization: `Bearer ${bearer}` },
          }),
        ),
    ]);
  }

  // Started here so StrictMode can make and drop a session: nothing is sent
  // until she enters the password.
  const finished = drive().catch(async (error: unknown) => {
    set({
      phase: "failed",
      error: codeOf(error),
      outcomeUnknown,
      busy: false,
    });
    await stopRun();
    // A request still in flight at dispose time may have opened a session.
    if (closed) {
      store?.lock();
      await signOut();
    }
  });

  return {
    snapshot: () => snapshot,
    subscribe(listener: (value: Snapshot) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    finished,
    unlock: (password: string) => answer("locked", password),
    ask: () => answer("ready", true),
    permit: (yes: boolean) => answer("permission", yes),
    sendForm: (intent: Intent) => answer("form", intent),
    allow: (password: string) => answer("waiting", password),
    decline: () => answer("waiting", null),
    confirm: (yes: boolean) => answer("confirm", yes),
    reauth: (password: string) => answer("reauth", password),
    async probe(kind: Probe) {
      if (snapshot.phase !== "done" || snapshot.busy) return;
      set({ busy: true, notice: null });
      try {
        const result = await bridge(`/demo/runs/${runId}/probes`, { kind });
        const seen = {
          status: Number(result.status),
          code: typeof result.code === "string" ? result.code : null,
        };
        set({ busy: false, probes: { ...snapshot.probes, [kind]: seen } });
      } catch (error) {
        set({ busy: false, notice: codeOf(error) });
      }
    },
    // Replay or leaving: lock the wallet, stop the agent, sign out.
    async dispose() {
      if (closed) return;
      closed = true;
      listeners.clear();
      pending?.reject(new Closed());
      pending = null;
      store?.lock();
      await Promise.all([stopRun(), signOut()]);
      await store?.close().catch(() => {});
    },
  };
}

export type LiveSession = ReturnType<typeof createLiveSession>;
