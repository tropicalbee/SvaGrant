export type ListenName =
  "ISSUER" | "WALLET_AUTH" | "HOSPITAL" | "ATTENDANT" | "RUNNER";

function port(value: string, name: string): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < 1 || number > 65535)
    throw new Error(`Invalid setting ${name}`);
  return number;
}

export function listenAddress(
  env: NodeJS.ProcessEnv,
  name: ListenName,
  defaultPort: number,
): { host: string; port: number } {
  const host = env.SVAGRANT_BIND_HOST?.trim() || "localhost";
  const portName = `SVAGRANT_${name}_PORT`;
  const explicit = env[portName]?.trim();
  if (explicit) return { host, port: port(explicit, portName) };
  const urlName = `SVAGRANT_${name}_URL`;
  const address = env[urlName]?.trim();
  if (!address) return { host, port: defaultPort };
  if (!URL.canParse(address)) throw new Error(`Invalid setting ${urlName}`);
  // A public address without a port sits behind a proxy.
  const { port: stated } = new URL(address);
  return { host, port: stated ? port(stated, urlName) : defaultPort };
}
