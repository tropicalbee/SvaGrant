// The calendar file: the time and the place, and nothing about the person.
import { expect, test } from "vitest";

import { calendarFile } from "./calendar";

const at = new Date("2030-01-01T00:00:00Z");

test("10:00 in India is 4:30 UTC, and the visit takes 30 minutes", () => {
  const file = calendarFile("2030-01-03T10:00:00+05:30", at);
  expect(file).toContain("DTSTART:20300103T043000Z\r\n");
  expect(file).toContain("DTEND:20300103T050000Z\r\n");
});

test("the file is exactly this: no department, reason or name", () => {
  expect(calendarFile("2030-01-03T04:30:00Z", at)).toBe(
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//SvaGrant//Demo//EN",
      "BEGIN:VEVENT",
      "UID:1893645000000@svagrant",
      "DTSTAMP:20300101T000000Z",
      "DTSTART:20300103T043000Z",
      "DTEND:20300103T050000Z",
      "SUMMARY:Visit at Demo Hospital",
      "LOCATION:Demo Hospital\\, 12 Sample Road",
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n"),
  );
});
