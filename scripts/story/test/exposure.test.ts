import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { findDetails } from "../exposure.mts";

const details = {
  identity_number: "234567890125",
  full_name: "Meera Raman",
  date_of_birth: "1964-05-12",
  care_of: "C/O R. Raman",
  pincode: "600020",
  department: "cardiology",
  slot: "2027-01-05T04:30:00.000Z",
};

const base64 = (text: string) => Buffer.from(text).toString("base64");
const base64url = (text: string) => Buffer.from(text).toString("base64url");
const digest = (text: string) => createHash("sha256").update(text);

// A disclosure as it is inside an SD-JWT, inside a form body.
const disclosure = base64url(
  JSON.stringify(["TEST_salt", "full_name", "Meera Raman"]),
);

test.each([
  ["plain, any case", "name is MEERA RAMAN.", "full_name"],
  ["JSON-escaped", '{"a":"Meera\\u0020Raman"}', "full_name"],
  ["escaped slash", '{"a":"C\\/O R. Raman"}', "care_of"],
  ["percent-encoded", "n=Meera%20Raman", "full_name"],
  ["form-encoded", "n=C%2FO+R.+Raman", "care_of"],
  ["base64", `x ${base64("Meera Raman")} y`, "full_name"],
  ["base64url", base64url("C/O R. Raman"), "care_of"],
  ["JWT part", `h.${base64url('{"pin":"600020"}')}.sig`, "pincode"],
  [
    "SD-JWT in a form",
    `presentation=eyJh.eyJi.c2ln~${disclosure}~`,
    "full_name",
  ],
  ["SHA-256 hex", digest("234567890125").digest("hex"), "identity_number"],
  ["SHA-256 base64", digest("Meera Raman").digest("base64url"), "full_name"],
  ["ISO date", "born 1964-05-12", "date_of_birth"],
  ["written date", "born 12 May 1964", "date_of_birth"],
  ["slashed date", "born 12/05/1964", "date_of_birth"],
  ["dashed date", "born 12-05-1964", "date_of_birth"],
  ["digits between punctuation", '{"pin":600020}', "pincode"],
  ["inside another word", "xcardiologyx", "department"],
  ["time without milliseconds", "at 2027-01-05T04:30:00Z", "slot"],
])("finds a detail: %s", (_name, text, expected) => {
  expect(findDetails(text, details)).toEqual([expected]);
});

test.each([
  ["a pincode inside a UUID", "ab600020-0000-4000-8000-000000000000"],
  ["a pincode inside a longer number", "16000207"],
  ["another name", "Meera Sharma"],
  ["another day", "born 13 May 1964"],
  ["only references", '{"workflow_id":"w","state":"COMPLETED"}'],
])("finds nothing in %s", (_name, text) => {
  expect(findDetails(text, details)).toEqual([]);
});

test("reads bytes and names every detail present once", () => {
  const bytes = Buffer.from("Meera Raman, 600020, Meera Raman");
  expect(findDetails(bytes, details)).toEqual(["full_name", "pincode"]);
});
