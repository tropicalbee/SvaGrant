import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, type ProxyOptions } from "vite";

// Local use only: the page reaches the services through its own address, on the
// addresses scripts/dev/setup.mts uses. The design gives the wallet an origin of
// its own. Only the paths the page calls are proxied.
const id = "[0-9a-f-]{36}";

function proxy(
  prefix: string,
  port: number,
  name: string,
  paths: string[],
): [string, ProxyOptions] {
  return [
    `^${prefix}(${paths.join("|")})(\\?.*)?$`,
    {
      target: `http://${name}.svagrant.localhost:${port}`,
      changeOrigin: true,
      // The services count requests by the visitor's address.
      xfwd: true,
      rewrite: (url) => url.slice(prefix.length),
    },
  ];
}

const proxies = Object.fromEntries([
  proxy("/svc/gateway", 3000, "gateway", [
    "/healthz",
    "/api/v1/citizen-sessions",
    "/api/v1/citizen-sessions/current",
    "/api/v1/citizen/workflows",
    `/api/v1/citizen/workflows/${id}`,
    `/api/v1/citizen/workflows/${id}/(intent-input|cancel|invitations)`,
    `/api/v1/citizen/workflows/${id}/visit/cancel`,
    "/api/v1/citizen/delegations",
    `/api/v1/citizen/delegations/${id}`,
    `/api/v1/citizen/delegations/${id}/(approve|revoke)`,
    `/api/v1/citizen/consents/${id}/method`,
    `/api/v1/citizen/operations/${id}/(approve|decline)`,
    "/api/v1/citizen/bookings",
    "/api/v1/citizen/activity",
    "/api/v1/citizen/invitations",
    "/api/v1/citizen/invitations/accept",
    `/api/v1/citizen/invitations/${id}/decision`,
    "/api/v1/citizen/run-tickets",
    "/api/v1/citizen/practice-desk",
    `/api/v1/citizen/workflows/${id}/trace`,
  ]),
  proxy("/svc/wallet", 3002, "wallet", [
    "/v1/guests",
    "/v1/sessions",
    "/v1/sessions/reauth",
    "/v1/sessions/current",
    "/v1/gateway-assertions",
    "/v1/credential-offers",
    "/v1/consents/pending",
    `/v1/consents/${id}/decision`,
    `/v1/consents/${id}/challenge`,
  ]),
  proxy("/svc/hospital", 3003, "hospital", [
    "/intents",
    "/intents/slots",
    "/intents/current",
    "/visits/current",
    "/verifications/presentations",
    "/staff/sessions",
    "/staff/sessions/current",
    "/staff/desk",
    "/staff/visits",
    `/staff/visits/${id}`,
    `/staff/visits/${id}/reason`,
    "/staff/tickets/[A-Za-z0-9]{1,16}/decision",
    "/staff/passes/check",
  ]),
  proxy("/svc/attendant", 3004, "attendant", ["/verifications/presentations"]),
  proxy("/svc/runner", 3006, "agent-runner", [
    "/runs",
    `/runs/${id}`,
    `/runs/${id}/stop`,
    "/demonstrations",
    `/demonstrations/${id}/(attempts|end)`,
  ]),
  proxy("/svc/agent", 3005, "agent", [
    "/healthz",
    "/demo/runs",
    `/demo/runs/${id}`,
    `/demo/runs/${id}/(stop|probes)`,
  ]),
  proxy("/svc/issuer", 3001, "issuer", ["/\\.well-known/jwks\\.json"]),
  // wallet-core calls these two at the root of the issuer address.
  proxy("", 3001, "issuer", ["/token", "/credentials"]),
]);

// `--mode static` builds the scripted demo: files only, served from any path,
// with a stand-in for the wallet's keys.
const scriptedDemo: Plugin = {
  name: "svagrant-scripted-demo",
  config: (_, { mode }) =>
    mode === "static"
      ? {
          base: "./",
          resolve: {
            alias: {
              "@svagrant/wallet-core": path.resolve(
                import.meta.dirname,
                "./src/scripted/wallet-core.ts",
              ),
            },
          },
        }
      : undefined,
};

export default defineConfig({
  plugins: [react(), tailwindcss(), scriptedDemo],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      "@svagrant/wallet-core": path.resolve(
        import.meta.dirname,
        "../../packages/wallet-core/src/index.ts",
      ),
    },
  },
  // Only this page calls these proxies: no other origin may read them.
  server: { proxy: proxies, cors: false },
  preview: { proxy: proxies, cors: false },
});
