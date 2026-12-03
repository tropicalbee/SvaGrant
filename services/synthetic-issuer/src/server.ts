import { resolve } from "node:path";

import { buildIssuerApp } from "./app.js";

const app = await buildIssuerApp({ keyDirectory: resolve(".keys") });
await app.listen({ host: "127.0.0.1", port: 3001 });
