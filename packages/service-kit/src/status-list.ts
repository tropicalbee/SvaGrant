// Credentials name a public status address that does not resolve, so every
// verifier reads that one list from the issuer address in its settings.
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
  let issuer: URL;
  try {
    issuer = new URL(issuerUrl ?? "");
    const allowed =
      (issuer.protocol === "https:" &&
        issuer.hostname !== new URL(issuerIdentity).hostname) ||
      (issuer.protocol === "http:" && loopback(issuer.hostname));
    if (!allowed) throw new Error();
  } catch {
    throw new Error("Invalid issuer address for the status list");
  }
  const target = new URL("/status-lists/1", issuer).href;
  return (input, init) => {
    const address = input instanceof URL ? input.href : input;
    return fetchImpl(address === publicStatusUrl ? target : input, init);
  };
}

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
    if (typeof url !== "string" || !URL.canParse(url)) throw invalid();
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
