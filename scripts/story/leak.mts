export interface AgentResponse {
  body: string;
  headers: Record<string, string>;
}

function expanded(value: unknown): string[] {
  if (typeof value === "string") {
    const result = [value];
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed !== value) result.push(...expanded(parsed));
    } catch {
      /* Ordinary strings need no decoding. */
    }
    return result;
  }
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([key, child]) => [
      key,
      ...expanded(child),
    ]);
  return [];
}

// Rows from a service's own database. Only values are scanned: the column names
// are public schema, and "service_subject_ref" is one of them.
export function scanRows(
  rows: Record<string, unknown>[],
  forbiddenValues: string[],
): void {
  scanTranscript(
    [
      {
        body: JSON.stringify(rows.map((row) => Object.values(row))),
        headers: {},
      },
    ],
    forbiddenValues,
  );
}

export function scanTranscript(
  responses: AgentResponse[],
  forbiddenValues: string[],
): void {
  // Case is ignored: "Cardiology" gives away as much as "cardiology".
  const needles = [
    "service_subject_ref",
    ...forbiddenValues.filter(Boolean),
  ].map((needle) => needle.toLowerCase());
  for (const response of responses) {
    const values = [
      ...expanded(response.body),
      ...expanded(response.headers),
    ].map((value) => value.toLowerCase());
    if (
      values.some((value) =>
        needles.some((needle) =>
          needle.length < 4 ? value === needle : value.includes(needle),
        ),
      )
    )
      throw new Error("Agent privacy check failed");
  }
}
