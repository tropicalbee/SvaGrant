// Slots belong to a calendar; two calendars never block each other. A request
// that names none uses this one.
export const sharedCalendar = "00000000-0000-0000-0000-000000000000";

export const departments = [
  { id: "cardiology", name: "Cardiology (heart)" },
  { id: "orthopaedics", name: "Orthopaedics (bones)" },
  { id: "general", name: "General medicine" },
  { id: "eye", name: "Eye clinic" },
  { id: "ent", name: "Ear, nose and throat" },
];

const indiaOffsetMs = 5.5 * 60 * 60 * 1000;
// 9:30, 10:00, 11:00 and 11:30 am India time, as minutes after UTC midnight.
const slotMinutes = [240, 270, 330, 360];

// The next five weekdays, starting tomorrow in India.
export function upcomingSlots(now: Date): string[] {
  const india = new Date(now.getTime() + indiaOffsetMs);
  const slots: string[] = [];
  for (let offset = 1; slots.length < 5 * slotMinutes.length; offset++) {
    const day = new Date(
      Date.UTC(
        india.getUTCFullYear(),
        india.getUTCMonth(),
        india.getUTCDate() + offset,
      ),
    );
    if (day.getUTCDay() % 6 === 0) continue;
    for (const minutes of slotMinutes)
      slots.push(
        new Date(day.getTime() + minutes * 60_000)
          .toISOString()
          .replace(".000Z", "Z"),
      );
  }
  return slots;
}
