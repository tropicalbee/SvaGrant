import type { EventEmitter } from "node:events";

// Keeps a service alive when PostgreSQL closes its connections; Node ends the
// process on an "error" event that nobody listens to. A running query still
// rejects, and pg's pool drops the dead client by itself.
export function surviveDatabaseLoss(
  pool: EventEmitter,
  report: () => void,
): void {
  const watched = new WeakSet<EventEmitter>();
  let reported = false;
  // Nothing of the error is passed on: pg's holds the whole client.
  const lost = () => {
    if (reported) return;
    reported = true;
    report();
  };
  // An idle client that was cut.
  pool.on("error", lost);
  // A checked-out client between queries has only its own listeners.
  pool.on("connect", (client: EventEmitter) => {
    // A new connection: the next loss is another outage.
    reported = false;
    if (watched.has(client)) return;
    watched.add(client);
    client.on("error", lost);
  });
}
