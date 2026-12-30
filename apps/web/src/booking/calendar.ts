// The file behind "Add to calendar". Calendars are shared, so it never says the
// department, the reason or a name.
import { HOSPITAL_ADDRESS } from "./words";

const MINUTES = 30;

const stamp = (at: Date) => at.toISOString().replace(/[-:]|\.\d{3}/g, "");

// RFC 5545, 3.3.11.
const escaped = (text: string) =>
  text.replace(/[\\;,]/g, "\\$&").replace(/\n/g, "\\n");

export function calendarFile(slot: string, now: Date) {
  const start = new Date(slot);
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//SvaGrant//Demo//EN",
    "BEGIN:VEVENT",
    `UID:${start.getTime()}@svagrant`,
    `DTSTAMP:${stamp(now)}`,
    `DTSTART:${stamp(start)}`,
    `DTEND:${stamp(new Date(start.getTime() + MINUTES * 60_000))}`,
    `SUMMARY:${escaped("Visit at Demo Hospital")}`,
    `LOCATION:${escaped(HOSPITAL_ADDRESS)}`,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

export function saveCalendarFile(slot: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(
    new Blob([calendarFile(slot, new Date())], { type: "text/calendar" }),
  );
  link.download = "visit.ics";
  link.click();
  URL.revokeObjectURL(link.href);
}
