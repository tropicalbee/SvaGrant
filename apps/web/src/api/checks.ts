// The checks a citizen's answer goes through, shared with the old live client.
import { LiveError } from "@/live/http";

// Codes that mean the answer was lost, not that the request was refused.
export const ANSWER_LOST = [
  "CONNECTION_LOST",
  "INTERNAL_ERROR",
  "INVALID_RESPONSE",
  "UPSTREAM_ERROR",
];

// What a person is asked to approve must be what the page says it is.
export function requireMatch(
  body: unknown,
  expected: Record<string, string | number>,
) {
  const value = body as Record<string, unknown> | undefined;
  if (Object.entries(expected).some(([key, want]) => value?.[key] !== want))
    throw new LiveError("REQUEST_MISMATCH");
}
