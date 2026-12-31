import { expect, test } from "vitest";
import { findDetails } from "../exposure.mts";
import { runOrdinary, StandIns, type Access } from "../ordinary.mts";

const people = {
  meera: {
    full_name: "Meera Raman",
    date_of_birth: "1964-05-12",
    residential_address: { street: "Jasmine Street" },
  },
  tara: { full_name: "Tara Raman" },
};
const visit = {
  department: "cardiology",
  slot: "2027-01-05T04:30:00.000Z",
  reason: "made-up reason 41af",
};
const narrow: Access = {
  person: "meera",
  services: ["hospital"],
  fields: ["full_name"],
};

test("a token books for its own person at its own service", () => {
  const world = new StandIns(people);
  const token = world.login(narrow);
  expect(world.book(token, "meera", visit).status).toBe(200);
  expect(world.bookings).toHaveLength(1);
});

test.each([
  ["another person", narrow, "tara", 403, "SUBJECT_MISMATCH"],
  [
    "another service",
    { ...narrow, services: ["pass-desk"] },
    "meera",
    403,
    "FORBIDDEN",
  ],
])("refuses %s and keeps nothing", (_name, access, person, status, code) => {
  const world = new StandIns(people);
  const reply = world.book(world.login(access), person, visit);
  expect(reply).toMatchObject({ status, code });
  expect(world.bookings).toEqual([]);
});

test("a revoked or unknown token does nothing", () => {
  const world = new StandIns(people);
  const token = world.login({ person: "*", services: "*", fields: "*" });
  world.revoke(token);
  expect(world.book(token, "meera", visit).code).toBe("GRANT_REVOKED");
  expect(world.pass(token, "meera").code).toBe("GRANT_REVOKED");
  expect(world.record(token, "meera", ["full_name"]).code).toBe(
    "GRANT_REVOKED",
  );
  expect(world.book("nobody", "meera", visit).code).toBe("UNAUTHENTICATED");
  expect([...world.bookings, ...world.passes]).toEqual([]);
});

test("a record gives only the fields the token may read", () => {
  const world = new StandIns(people);
  const token = world.login(narrow);
  const given = world.record(token, "meera", ["full_name"]);
  expect(JSON.parse(given.body)).toEqual({ full_name: "Meera Raman" });
  const refused = world.record(token, "meera", ["residential_address"]);
  expect(refused).toMatchObject({ status: 403, code: "CLAIM_NOT_ALLOWED" });
  expect(refused.body).not.toContain("Jasmine");
});

const outcomes = (kind: "wide" | "careful") =>
  Object.fromEntries(
    Object.entries(runOrdinary(kind, people, visit).attempts).map(
      ([name, attempt]) => [name, attempt.outcome],
    ),
  );

test("the wide agent is stopped only after its token was taken back", () => {
  expect(outcomes("wide")).toEqual({
    A: "succeeded",
    B: "succeeded",
    C: "succeeded",
    D: "succeeded",
    E: "refused",
    F: "succeeded",
  });
});

test("the careful agent is held by its narrow token, not by an approval", () => {
  expect(outcomes("careful")).toEqual({
    A: "succeeded",
    B: "succeeded",
    C: "refused",
    D: "refused",
    E: "refused",
    F: "refused",
  });
});

test("what each agent received is all it was told", () => {
  const details = {
    full_name: "Meera Raman",
    street: "Jasmine Street",
    reason: visit.reason,
  };
  const wide = runOrdinary("wide", people, visit);
  const careful = runOrdinary("careful", people, visit);
  expect(findDetails(wide.received, details)).toEqual([
    "full_name",
    "street",
    "reason",
  ]);
  expect(findDetails(careful.received, details)).toEqual([
    "full_name",
    "reason",
  ]);
  expect([wide.booked, careful.booked]).toEqual([true, true]);
});
