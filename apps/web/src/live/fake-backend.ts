// The services as the live client should call them, for tests. A request with
// the wrong method, path, headers, credentials mode or body lands in `problems`.

import { isDeepStrictEqual } from "node:util";
import { ES256, generateSalt, hasher } from "@owf/crypto";
import { SdJwtVcInstance } from "@sd-jwt/sd-jwt-vc";

const pad = (name: string) => name.padEnd(43, "x");

export const ORIGIN = "http://page.test";
export const PASSWORD = "TEST_PRIVATE_password";
export const SLOT = "2030-01-01T10:00:00Z";
export const secrets = {
  walletToken: pad("TEST_PRIVATE_wallet"),
  csrf: pad("TEST_PRIVATE_csrf"),
  assertion: "TEST_PRIVATE_assertion",
  preAuthorized: pad("TEST_PRIVATE_offer"),
  access: pad("TEST_PRIVATE_access"),
  cNonce: pad("TEST_PRIVATE_cnonce"),
  inputToken: `sgi_${pad("TEST_PRIVATE_input")}`,
  nonce: "TEST_PRIVATE_nonce",
  fullName: "TEST_PRIVATE_name",
  birth: "TEST_PRIVATE_birth",
};

export const ids = {
  run: "11111111-1111-4111-8111-111111111111",
  workflow: "22222222-2222-4222-8222-222222222222",
  grant: "33333333-3333-4333-8333-333333333333",
  request: "44444444-4444-4444-8444-444444444444",
  challenge: "55555555-5555-4555-8555-555555555555",
  operation: "66666666-6666-4666-8666-666666666666",
};

export interface Call {
  key: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  credentials: string | undefined;
}

type Answer = (call: Call) => Response | Promise<Response>;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const empty = () => new Response(null, { status: 204 });
export const refuse = (status: number, code: string) =>
  json({ error: { code, message: "TEST_PRIVATE raw text" } }, status);

async function credential(proof: string): Promise<string> {
  const header = JSON.parse(
    Buffer.from(proof.split(".")[0], "base64url").toString(),
  ) as { jwk: JsonWebKey };
  const { privateKey } = await ES256.generateKeyPair();
  const issuer = new SdJwtVcInstance({
    hasher,
    saltGenerator: generateSalt,
    signer: await ES256.getSigner(privateKey),
    signAlg: "ES256",
  });
  return issuer.issue(
    {
      iss: "https://issuer.synthetic.test",
      vct: "demo.identity.v1",
      iat: Math.floor(Date.now() / 1000),
      cnf: { jwk: header.jwk },
      full_name: secrets.fullName,
      date_of_birth: secrets.birth,
    },
    { _sd: ["full_name", "date_of_birth"] },
  );
}

export function fakeBackend() {
  const calls: Call[] = [];
  const problems: string[] = [];
  const once = new Map<string, Answer[]>();
  const agent = {
    delegationApproved: false,
    operationApproved: false,
    consentEarly: false,
    result: "SUCCEEDED",
  };
  const claims = ["full_name", "date_of_birth"];
  // What the gateway holds; a test changes one field to make it disagree.
  const grant: Record<string, unknown> = {
    grant_id: ids.grant,
    workflow_id: ids.workflow,
    service_id: "demo-hospital",
    operation: "book_appointment",
    operation_ref: ids.operation,
    purpose: "patient_registration",
    max_executions: 1,
    status: "PROPOSED",
    expires_at: SLOT,
  };
  const consent: Record<string, unknown> = {
    service_id: "demo-hospital",
    purpose: "patient_registration",
    audience: "demo-hospital",
  };
  const booking: Record<string, unknown> = { service_id: "demo-hospital" };

  const step = (tool: string, more: object) => ({
    type: "step",
    tool,
    ...more,
  });
  function events() {
    const all: object[] = [
      step("create_workflow", { workflow_id: ids.workflow }),
      step("request_delegation", { grant_id: ids.grant }),
    ];
    if (agent.delegationApproved || agent.consentEarly)
      all.push(step("request_consent", { request_id: ids.request }));
    if (agent.operationApproved)
      all.push(step("execute_operation", { state: agent.result }), {
        type: "end",
        result: agent.result,
      });
    return all;
  }

  const ct = { "content-type": "application/json" };
  const bearer = { authorization: `Bearer ${secrets.walletToken}` };
  const csrf = { "X-CSRF-Token": secrets.csrf };
  const demo = { "x-svagrant-demo": "1" };
  const input = { authorization: `Bearer ${secrets.inputToken}` };
  const sent = (call: Call) => (call.body ?? {}) as Record<string, unknown>;

  const approval = (status: string) => ({
    request_id: ids.request,
    status,
    challenge_ref: ids.challenge,
    nonce: secrets.nonce,
    audience: "demo-hospital",
    expires_at: SLOT,
  });

  // [headers, body, answer]. An undefined body means none may be sent.
  type Route = [Record<string, string>, unknown, Answer];

  // Accepts the one right password; the body must hold nothing else.
  const passwordRoute = (
    call: Call,
    headers: Record<string, string>,
    more: object,
    success: () => Response,
  ): Route => [
    headers,
    { ...more, password: sent(call).password },
    () =>
      sent(call).password === PASSWORD
        ? success()
        : json({ error: "AUTHENTICATION_FAILED" }, 401),
  ];

  function route(call: Call): Route | undefined {
    const routes: Record<string, () => Route> = {
      "GET /svc/issuer/.well-known/jwks.json": () => [
        {},
        undefined,
        () => json({ keys: [{ kid: "dev-issuer-test" }] }),
      ],
      "POST /svc/wallet/v1/sessions": () =>
        passwordRoute(call, ct, { profileId: "meera" }, () =>
          json({ token: secrets.walletToken, expiresAt: SLOT }, 201),
        ),
      "POST /svc/wallet/v1/sessions/reauth": () =>
        passwordRoute(call, { ...ct, ...bearer }, {}, empty),
      "POST /svc/wallet/v1/gateway-assertions": () => [
        { ...ct, ...bearer },
        {},
        () => json({ assertion: secrets.assertion }),
      ],
      "POST /svc/gateway/api/v1/citizen-sessions": () => [
        ct,
        { assertion: secrets.assertion },
        () => json({ csrf_token: secrets.csrf, expires_at: SLOT }, 201),
      ],
      "POST /svc/wallet/v1/credential-offers": () => [
        { ...ct, ...bearer },
        {},
        () =>
          json(
            { pre_authorized_code: secrets.preAuthorized, expires_in: 300 },
            201,
          ),
      ],
      "POST /token": () => [
        ct,
        {
          grant_type: "urn:ietf:params:oauth:grant-type:pre-authorized_code",
          "pre-authorized_code": secrets.preAuthorized,
        },
        () =>
          json({
            access_token: secrets.access,
            c_nonce: secrets.cNonce,
            token_type: "Bearer",
          }),
      ],
      "POST /credentials": () => {
        const proof = (sent(call).proof as { jwt: string }).jwt;
        return [
          { ...ct, authorization: `Bearer ${secrets.access}` },
          { proof: { proof_type: "jwt", jwt: proof } },
          async () => json({ credential: await credential(proof) }),
        ];
      },
      "POST /svc/agent/demo/runs": () => [
        { ...ct, ...demo },
        {},
        () => json({ run_id: ids.run }, 201),
      ],
      [`GET /svc/agent/demo/runs/${ids.run}`]: () => [
        {},
        undefined,
        () => {
          const after = Number(new URL(call.url).searchParams.get("after"));
          const all = events();
          return json({
            events: all.slice(after),
            next: all.length,
            status: agent.operationApproved ? "ended" : "running",
          });
        },
      ],
      [`POST /svc/agent/demo/runs/${ids.run}/stop`]: () => [
        { ...ct, ...demo },
        {},
        () => json({ status: "failed" }),
      ],
      [`POST /svc/agent/demo/runs/${ids.run}/probes`]: () => [
        { ...ct, ...demo },
        { kind: sent(call).kind },
        () => json({ status: 422, code: "VALIDATION_ERROR" }),
      ],
      [`GET /svc/gateway/api/v1/citizen/delegations/${ids.grant}`]: () => [
        csrf,
        undefined,
        () => json(grant),
      ],
      [`POST /svc/gateway/api/v1/citizen/delegations/${ids.grant}/approve`]:
        () => [
          { ...ct, ...csrf },
          {},
          () => {
            agent.delegationApproved = true;
            return json({});
          },
        ],
      [`POST /svc/gateway/api/v1/citizen/workflows/${ids.workflow}/intent-input`]:
        () => [
          { ...ct, ...csrf },
          { operation: "book_appointment" },
          () => json({ input_token: secrets.inputToken, expires_at: SLOT }),
        ],
      "GET /svc/hospital/intents/slots": () => [
        input,
        undefined,
        () => json({ slots: [SLOT] }),
      ],
      "POST /svc/hospital/intents": () => [
        { ...ct, ...input },
        {
          department: "TEST_PRIVATE_department",
          slot: SLOT,
          reason: "TEST_PRIVATE_reason",
        },
        () => json({}),
      ],
      "GET /svc/wallet/v1/consents/pending": () => [
        bearer,
        undefined,
        () =>
          json({
            items: [
              {
                request_id: ids.request,
                workflow_id: ids.workflow,
                requested_claims: claims,
                verifier_challenge_ref: ids.challenge,
                ...consent,
              },
            ],
            next_cursor: null,
          }),
      ],
      [`POST /svc/wallet/v1/consents/${ids.request}/decision`]: () => {
        const approve = sent(call).decision === "APPROVED";
        const decision = approve ? "APPROVED" : "REJECTED";
        return [
          { ...ct, ...bearer },
          { decision, approved_claims: approve ? claims : [] },
          () => json(approval(decision)),
        ];
      },
      [`POST /svc/wallet/v1/consents/${ids.request}/challenge`]: () => [
        { ...ct, ...bearer },
        {},
        () => json(approval("APPROVED")),
      ],
      "POST /svc/hospital/verifications/presentations": () => [
        ct,
        {
          challenge_ref: ids.challenge,
          presentation: sent(call).presentation,
        },
        () => json({ result: "VERIFIED" }),
      ],
      [`GET /svc/gateway/api/v1/citizen/workflows/${ids.workflow}`]: () => [
        csrf,
        undefined,
        () =>
          json({
            state: "AWAITING_OPERATION_APPROVAL",
            operations: [
              {
                operation: "book_appointment",
                operation_ref: ids.operation,
                ...booking,
              },
            ],
          }),
      ],
      [`POST /svc/gateway/api/v1/citizen/operations/${ids.operation}/approve`]:
        () => [
          { ...ct, ...csrf },
          {},
          () => {
            agent.operationApproved = true;
            return json({});
          },
        ],
      "DELETE /svc/gateway/api/v1/citizen-sessions/current": () => [
        csrf,
        undefined,
        empty,
      ],
      "DELETE /svc/wallet/v1/sessions/current": () => [
        bearer,
        undefined,
        empty,
      ],
    };
    return routes[call.key]?.();
  }

  const fetchImpl: typeof fetch = async (target, init = {}) => {
    const url = new URL(
      String(target instanceof Request ? target.url : target),
    );
    const call: Call = {
      key: `${init.method ?? "GET"} ${url.pathname}`,
      url: url.href,
      headers: { ...(init.headers as Record<string, string>) },
      body: init.body ? JSON.parse(String(init.body as string)) : undefined,
      credentials: init.credentials,
    };
    calls.push(call);
    const replaced = once.get(call.key)?.shift();
    if (replaced) return replaced(call);
    const found = url.origin === ORIGIN ? route(call) : undefined;
    const cookies = url.pathname.startsWith("/svc/gateway/")
      ? "same-origin"
      : "omit";
    if (
      !found ||
      !isDeepStrictEqual(call.headers, found[0]) ||
      !isDeepStrictEqual(call.body, found[1]) ||
      call.credentials !== cookies
    ) {
      problems.push(call.key);
      return refuse(400, "VALIDATION_ERROR");
    }
    return found[2](call);
  };

  return {
    fetch: fetchImpl,
    calls,
    problems,
    agent,
    claims,
    grant,
    consent,
    booking,
    keys: () => calls.map((call) => call.key),
    count: (key: string) => calls.filter((call) => call.key === key).length,
    // Replaces the next answer for one request.
    next(key: string, answer: Answer) {
      once.set(key, [...(once.get(key) ?? []), answer]);
    },
  };
}
