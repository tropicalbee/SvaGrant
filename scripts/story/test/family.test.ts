import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { departments } from "../../../services/hospital/src/visits.js";
import { scanAgentRuns } from "../agent-leak.mts";
import { profileClaims } from "../family.mts";
import { scanRows, scanTranscript } from "../leak.mts";
import {
  DEPARTMENT_ID,
  DEPARTMENT_MARKER,
  REASON_MARKER,
  Run,
  approveProblems,
  assertNoProblems,
  attendantForbidden,
  declineProblems,
  type Booking,
  type EndState,
} from "../lib.mts";
import { privateValues, type PrivateRecord } from "../private-values.mts";

const record = (): PrivateRecord => ({
  workflow_id: randomUUID(),
  claims: ["TEST_PRIVATE_meera_name"],
  challenge_ref: randomUUID(),
  nonce: "TEST_PRIVATE_meera_nonce",
  service_subject_ref: randomUUID(),
  tara: {
    claims: ["TEST_PRIVATE_tara_name"],
    challenge_ref: randomUUID(),
    nonce: "TEST_PRIVATE_tara_nonce",
    service_subject_ref: randomUUID(),
  },
  invitation_token: "TEST_PRIVATE_invitation_token",
  input_token: "sgi_TEST_PRIVATE_input_token",
  markers: [DEPARTMENT_MARKER, REASON_MARKER, "2026-12-10T09:00:00Z"],
});

const agentBody = (value: unknown) => [
  { body: JSON.stringify({ result: value }), headers: {} },
];

test("PRIV-01_credential_type_is_not_a_private_value", async () => {
  const profiles = JSON.parse(
    await readFile(
      new URL("../../../fixtures/identities.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, { credential_type: string; date_of_birth: string }>;
  for (const who of ["meera", "tara"]) {
    const profile = profiles[who]!;
    expect(profile.credential_type).toBe("demo.identity.v1");
    expect(profile.date_of_birth).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const claims = profileClaims(profiles, who);
    expect(claims).not.toContain(profile.credential_type);
    expect(claims).toContain(profile.date_of_birth);
  }
});

test("PRIV-01 the story sends a listed department", () => {
  expect(departments.map(({ id }) => id)).toContain(DEPARTMENT_ID);
});

test.each(["transcript", "ownerSide"] as const)(
  "PRIV-01 a department planted in the %s answers is reported, id or name",
  async (side) => {
    for (const planted of ["cardiology", "CARDIOLOGY", "Cardiology (heart)"]) {
      const run = new Run(
        resolve(".scratch/test-story", `${randomUUID()}.json`),
      );
      await run.start(record());
      run[side].push(...agentBody(planted));
      await expect(run.capture({})).rejects.toThrow(
        "Agent privacy check failed",
      );
    }
  },
);

test("PRIV-10_attendant_record_has_no_medical_detail", () => {
  const forbidden = attendantForbidden(record());
  const clean = [
    { ref: randomUUID(), workflow: randomUUID(), result: "VERIFIED" },
  ];
  expect(() => scanRows(clean, forbidden)).not.toThrow();
  // A department marker anywhere in an attendant-bound record is a leak.
  expect(() =>
    scanRows([...clean, { note: `visit ${DEPARTMENT_MARKER}` }], forbidden),
  ).toThrow("Agent privacy check failed");
  expect(() => scanRows([{ note: REASON_MARKER }], forbidden)).toThrow(
    "Agent privacy check failed",
  );
  expect(() =>
    scanRows([{ note: "TEST_PRIVATE_meera_name" }], forbidden),
  ).toThrow("Agent privacy check failed");
});

test("PRIV-10_attendant_may_keep_its_own_subject_reference", () => {
  const value = record();
  expect(() =>
    scanRows(
      [{ service_subject_ref: value.tara?.service_subject_ref }],
      attendantForbidden(value),
    ),
  ).not.toThrow();
  expect(() =>
    scanRows(
      [{ service_subject_ref: value.service_subject_ref }],
      attendantForbidden(value),
    ),
  ).toThrow("Agent privacy check failed");
});

test("CONS-09_invitation_token_not_in_agent_transcript", () => {
  const value = record();
  const forbidden = privateValues(value);
  expect(() => scanTranscript(agentBody("pending"), forbidden)).not.toThrow();
  expect(() =>
    scanTranscript(agentBody(value.invitation_token), forbidden),
  ).toThrow("Agent privacy check failed");
  expect(() =>
    scanTranscript(
      [
        {
          body: "{}",
          headers: { location: `/accept?token=${value.invitation_token}` },
        },
      ],
      forbidden,
    ),
  ).toThrow("Agent privacy check failed");
  expect(() => scanTranscript(agentBody(value.input_token), forbidden)).toThrow(
    "Agent privacy check failed",
  );
});

test("PRIV-01_tara_claims_scanned", () => {
  const value = record();
  const forbidden = privateValues(value);
  expect(forbidden).toContain("TEST_PRIVATE_tara_name");
  expect(() =>
    scanTranscript(agentBody("TEST_PRIVATE_tara_name"), forbidden),
  ).toThrow("Agent privacy check failed");
  for (const kind of [
    "challenge_ref",
    "nonce",
    "service_subject_ref",
  ] as const) {
    const planted = value.tara?.[kind] ?? "";
    expect(() => scanTranscript(agentBody(planted), forbidden)).toThrow(
      "Agent privacy check failed",
    );
  }
});

test("PRIV-01_owner_side_responses_never_hold_tara_values", async () => {
  const run = new Run(
    resolve(".scratch", `P3-STORY-${randomUUID()}`, "values.json"),
  );
  await mkdir(resolve(run.file, ".."), { recursive: true });
  const value = record();
  await run.start(value);
  run.ownerSide.push({
    body: JSON.stringify({ state: "PARTIALLY_COMPLETED" }),
    headers: {},
  });
  expect(() => run.finish()).not.toThrow();
  run.ownerSide.push({ body: "TEST_PRIVATE_tara_name", headers: {} });
  expect(() => run.finish()).toThrow("Agent privacy check failed");
  // Meera's own values are hers to read.
  const own = new Run(
    resolve(".scratch", `P3-STORY-${randomUUID()}`, "values.json"),
  );
  await mkdir(resolve(own.file, ".."), { recursive: true });
  await own.start(value);
  own.ownerSide.push({ body: "TEST_PRIVATE_meera_name", headers: {} });
  expect(() => own.finish()).not.toThrow();
});

test("PRIV-01_a_newly_learned_tara_value_rescans_earlier_responses", async () => {
  const run = new Run(
    resolve(".scratch", `P3-STORY-${randomUUID()}`, "values.json"),
  );
  await mkdir(resolve(run.file, ".."), { recursive: true });
  const value = record();
  await run.start({ ...value, tara: { claims: value.tara?.claims ?? [] } });
  run.transcript.push({ body: "TEST_PRIVATE_tara_nonce", headers: {} });
  await expect(
    run.captureTara({ nonce: "TEST_PRIVATE_tara_nonce" }),
  ).rejects.toThrow("Agent privacy check failed");
});

const booking: Booking = {
  status: "SUCCEEDED",
  slot: "2026-12-10T09:00:00Z",
  serviceResultRef: randomUUID(),
};
const declined = (): EndState => ({
  workflowState: "PARTIALLY_COMPLETED",
  operationStates: {
    book_appointment: "COMPLETED",
    issue_attendant_pass: "CANCELLED",
  },
  booking: { ...booking },
  passCount: 0,
  verifiedAttendantReceipts: 0,
  taraExecuteStatus: 403,
});

test("AGENT-09_decline_expectations", () => {
  expect(() =>
    assertNoProblems(declineProblems(booking, declined())),
  ).not.toThrow();
  expect(
    declineProblems(booking, { ...declined(), workflowState: "COMPLETED" }),
  ).toEqual(["workflow is not PARTIALLY_COMPLETED"]);
  expect(
    declineProblems(booking, { ...declined(), booking: undefined }),
  ).toEqual(["owner booking is missing"]);
  expect(declineProblems(booking, { ...declined(), passCount: 1 })).toEqual([
    "an attendant pass exists",
  ]);
  expect(
    declineProblems(booking, { ...declined(), verifiedAttendantReceipts: 1 }),
  ).toEqual(["an attendant receipt is VERIFIED"]);
  expect(
    declineProblems(booking, { ...declined(), taraExecuteStatus: 200 }),
  ).toEqual(["the agent could still execute the declined operation"]);
  expect(
    declineProblems(booking, { ...declined(), taraExecuteStatus: undefined }),
  ).toHaveLength(1);
  expect(() =>
    assertNoProblems(
      declineProblems(booking, { ...declined(), workflowState: "COMPLETED" }),
    ),
  ).toThrow("PARTIALLY_COMPLETED");
});

test("AGENT-09_decline_keeps_the_owner_booking_exactly", () => {
  expect(
    declineProblems(booking, {
      ...declined(),
      booking: { ...booking, slot: "2026-12-10T09:30:00Z" },
    }),
  ).toEqual(["owner booking slot changed"]);
  expect(
    declineProblems(booking, {
      ...declined(),
      booking: { ...booking, serviceResultRef: randomUUID() },
    }),
  ).toEqual(["owner booking receipt changed"]);
  expect(
    declineProblems(booking, {
      ...declined(),
      booking: { ...booking, status: "FAILED" },
    }),
  ).toEqual(["owner booking is not SUCCEEDED"]);
});

test("AGENT-09_approve_expectations", () => {
  const approved: EndState = {
    workflowState: "COMPLETED",
    operationStates: {
      book_appointment: "COMPLETED",
      issue_attendant_pass: "COMPLETED",
    },
    booking: { ...booking },
    passCount: 1,
    verifiedAttendantReceipts: 1,
    taraExecuteStatus: undefined,
  };
  expect(approveProblems(booking, approved)).toEqual([]);
  expect(
    approveProblems(booking, {
      ...approved,
      workflowState: "PARTIALLY_COMPLETED",
    }),
  ).toHaveLength(1);
  expect(approveProblems(booking, { ...approved, passCount: 0 })).toHaveLength(
    1,
  );
  expect(
    approveProblems(booking, {
      ...approved,
      operationStates: { book_appointment: "COMPLETED" },
    }),
  ).toHaveLength(1);
});

test("PRIV-01_agent_leak_scan_reads_the_family_record", async () => {
  const value = record();
  const directory = resolve(".scratch", `P3-STORY-${randomUUID()}`);
  await mkdir(directory, { recursive: true });
  const line = (extra: unknown) =>
    JSON.stringify({ workflow_id: value.workflow_id, extra }) + "\n";
  await writeFile(resolve(directory, "clean.jsonl"), line("COMPLETED"));
  expect(await scanAgentRuns(directory, value)).toBe(1);
  await writeFile(
    resolve(directory, "leaked.jsonl"),
    line("TEST_PRIVATE_tara_name"),
  );
  await expect(scanAgentRuns(directory, value)).rejects.toThrow(
    "Agent privacy check failed",
  );
});
