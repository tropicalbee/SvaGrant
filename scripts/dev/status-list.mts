// Dev-only wiring for credential status. Credentials name a public status
// address that does not resolve, so the launchers read it from the local issuer.
export const issuerIdentity = "https://issuer.synthetic.test";
export const publicStatusUrl = `${issuerIdentity}/status-lists/1`;

const loopback = (hostname: string): boolean =>
  hostname === "localhost" ||
  hostname === "127.0.0.1" ||
  hostname.endsWith(".localhost");

export function statusListFetch(
  issuerUrl: string | undefined,
  fetchImpl: typeof fetch = fetch,
): typeof fetch {
  let local: URL;
  try {
    local = new URL(issuerUrl ?? "");
    if (
      !["http:", "https:"].includes(local.protocol) ||
      !loopback(local.hostname)
    )
      throw new Error();
  } catch {
    throw new Error("Dev status list needs a local issuer address");
  }
  const target = new URL("/status-lists/1", local).href;
  return (input, init) => {
    const address = input instanceof URL ? input.href : input;
    return fetchImpl(address === publicStatusUrl ? target : input, init);
  };
}

// The hospital's parser is private to its config, so the attendant launcher
// applies the same checks here.
export function parseStatusLists(
  value: string | undefined,
): Record<string, string> {
  const invalid = () => new Error("Invalid status list setting");
  if (value === undefined || !value.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalid();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw invalid();
  const urls: Record<string, string> = {};
  for (const [issuer, url] of Object.entries(parsed)) {
    if (typeof url !== "string") throw invalid();
    const address = new URL(url);
    const local =
      loopback(address.hostname) || address.hostname.endsWith(".test");
    if (
      !(
        address.protocol === "https:" ||
        (address.protocol === "http:" && local)
      ) ||
      address.username ||
      address.password ||
      address.search ||
      address.hash
    )
      throw invalid();
    urls[issuer] = address.toString();
  }
  return urls;
}
