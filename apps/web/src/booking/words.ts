// Dates and names as the screens say them (docs/DESIGN.md, "Words").

// Visit times are the hospital's, in India; deadlines are the reader's own.
const INDIA = "Asia/Kolkata";

function parts(value: string | number, timeZone?: string) {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  return Object.fromEntries(
    format.formatToParts(new Date(value)).map((p) => [p.type, p.value]),
  );
}

const clockOf = (p: Record<string, string>) =>
  `${p.hour}:${p.minute}\u00a0${p.dayPeriod!.toLowerCase()}`;

/** "Thursday 31 December" */
export const day = (slot: string) => {
  const p = parts(slot, INDIA);
  return `${p.weekday} ${p.day}\u00a0${p.month}`;
};
/** "10:00 am" */
export const time = (slot: string) => clockOf(parts(slot, INDIA));
export const slotLong = (slot: string) => `${day(slot)}, ${time(slot)}`;
/** For a select below 380 px: "Thu 31 Dec, 10:00 am" */
export const slotShort = (slot: string) => {
  const p = parts(slot, INDIA);
  return `${p.weekday!.slice(0, 3)} ${p.day}\u00a0${p.month!.slice(0, 3)}, ${time(slot)}`;
};

export const clock = (at: string | number) => clockOf(parts(at));

/** A time that is not today carries its day. */
export function when(at: string, now: number) {
  const same = (other: number) =>
    new Date(at).toDateString() === new Date(other).toDateString();
  if (same(now)) return clock(at);
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  if (same(next.getTime())) return `tomorrow, ${clock(at)}`;
  const p = parts(at);
  return `${p.weekday} ${p.day}\u00a0${p.month}, ${clock(at)}`;
}

/** The desk's hours, kept on one line. */
export const deskHours = "8\u00a0am to 6\u00a0pm";

/** A time with its day, today included. */
export const withDay = (at: string, now: number) => {
  const said = when(at, now);
  return said === clock(at) ? `today, ${said}` : said;
};

/** "12 May 1964" */
export const birth = (date: string) => {
  const p = parts(`${date}T12:00:00Z`, "UTC");
  return `${p.day}\u00a0${p.month}\u00a0${p.year}`;
};

/** "Cardiology (heart)" as a heading or a row: "Cardiology". */
export const shortDepartment = (name: string) => name.replace(/ \(.*\)$/, "");

// Made up, and marked so wherever they show.
export const HOSPITAL_ADDRESS = "Demo Hospital, 12 Sample Road";
export const HOSPITAL_PHONE = "000 000 0000";
