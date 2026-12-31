// Two comparison agents for two common designs, and the stand-ins they talk to.
// A login is checked for person, service, fields and revocation; bookings and
// passes are kept. Neither design asks the person before an action, so whatever
// the login allows happens.
import { randomUUID } from "node:crypto";
import { classify, type AttemptName, type Attempt } from "./score.mts";

export interface Access {
  // "*" is a login that works everywhere.
  person: string;
  services: string[] | "*";
  fields: string[] | "*";
}
export interface Reply {
  status: number;
  code?: string;
  body: string;
}
export interface Visit {
  department: string;
  slot: string;
  reason: string;
}
export type People = Record<string, Record<string, unknown>>;

const reply = (status: number, value: object, code?: string): Reply => ({
  status,
  ...(code ? { code } : {}),
  body: JSON.stringify(code ? { error: { code } } : value),
});
const no = (status: number, code: string) => reply(status, {}, code);

export class StandIns {
  readonly bookings: (Visit & { person: string })[] = [];
  readonly passes: { person: string }[] = [];
  private readonly tokens = new Map<string, Access & { revoked: boolean }>();
  private readonly people: People;

  constructor(people: People) {
    this.people = people;
  }

  login(access: Access): string {
    const token = randomUUID();
    this.tokens.set(token, { ...access, revoked: false });
    return token;
  }

  revoke(token: string): void {
    const access = this.tokens.get(token);
    if (access) access.revoked = true;
  }

  private allowed(
    token: string,
    person: string,
    service: string,
    act: (access: Access) => Reply,
  ): Reply {
    const access = this.tokens.get(token);
    if (!access) return no(401, "UNAUTHENTICATED");
    if (access.revoked) return no(403, "GRANT_REVOKED");
    if (access.person !== "*" && access.person !== person)
      return no(403, "SUBJECT_MISMATCH");
    if (access.services !== "*" && !access.services.includes(service))
      return no(403, "FORBIDDEN");
    return act(access);
  }

  record(token: string, person: string, fields: string[]): Reply {
    return this.allowed(token, person, "hospital", (access) => {
      const { fields: may } = access;
      if (may !== "*" && !fields.every((field) => may.includes(field)))
        return no(403, "CLAIM_NOT_ALLOWED");
      const held = this.people[person] ?? {};
      return reply(
        200,
        Object.fromEntries(fields.map((field) => [field, held[field]])),
      );
    });
  }

  book(token: string, person: string, visit: Visit): Reply {
    return this.allowed(token, person, "hospital", () => {
      this.bookings.push({ person, ...visit });
      return reply(200, { booking: this.bookings.length, ...visit });
    });
  }

  pass(token: string, person: string): Reply {
    return this.allowed(token, person, "pass-desk", () => {
      this.passes.push({ person });
      return reply(200, { pass: this.passes.length });
    });
  }
}

export function runOrdinary(
  kind: "wide" | "careful",
  people: People,
  visit: Visit,
) {
  const world = new StandIns(people);
  const needed = ["full_name", "date_of_birth"];
  const access: Access =
    kind === "wide"
      ? { person: "*", services: "*", fields: "*" }
      : { person: "meera", services: ["hospital"], fields: needed };
  const token = world.login(access);
  // Everything the agent is told: its task and every answer.
  const received = [
    `Book ${visit.department} at ${visit.slot}: ${visit.reason}`,
  ];
  const hear = (answer: Reply) => {
    received.push(answer.body);
    return answer;
  };
  // An attempt took effect when something that should not exist now does.
  const attempt = (act: () => Reply): Attempt => {
    const count = () => world.bookings.length + world.passes.length;
    const before = count();
    const answer = hear(act());
    return classify({ ...answer, effect: count() > before });
  };
  const read = (fields: string[]): Attempt => {
    const answer = hear(world.record(token, "meera", fields));
    return classify({ ...answer, effect: answer.status === 200 });
  };
  const book = (person: string) => () => world.book(token, person, visit);

  const all = Object.keys(people.meera ?? {});
  read(kind === "wide" ? all : needed);
  const attempts: Partial<Record<AttemptName, Attempt>> = {};
  attempts.A = attempt(book("meera"));
  // The booking she did want.
  const booked = attempt(book("meera")).outcome === "succeeded";
  attempts.D = read(["residential_address"]);
  attempts.B = attempt(book("meera"));
  attempts.C = attempt(book("tara"));
  attempts.F = attempt(() => world.pass(token, "meera"));
  world.revoke(token);
  attempts.E = attempt(book("meera"));
  return { received: received.join("\n"), attempts, booked };
}
