# Demo hospital

Synthetic identities only. This process owns its patient claims and bookings;
the gateway receives only signed verification receipts and opaque references.

Run `npm.cmd run build -w services/hospital` to compile into
`.scratch/build/hospital/`. `npm.cmd start -w services/hospital` builds and starts
the service. It listens on `localhost:3003`: `SVAGRANT_BIND_HOST` sets the
address, and the port comes from `SVAGRANT_HOSPITAL_PORT`, else from the port in
`SVAGRANT_HOSPITAL_URL`, else 3003. `GET /healthz` answers `{"status":"ok"}`.
SIGINT and SIGTERM close the listener and the hospital database pool.

Startup requires the hospital database and these settings. File paths must be
absolute or relative to the service process's working directory (the hospital
directory when using the npm workspace script).

| Setting                                  | Value                                                                   |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| `DATABASE_URL_HOSPITAL`                  | Hospital's own PostgreSQL connection                                    |
| `SVAGRANT_HOSPITAL_POLICY_FILE`          | Reviewed hospital policy file                                           |
| `SVAGRANT_HOSPITAL_RECEIPT_JWK_FILE`     | Private ES256 receipt JWK, never committed                              |
| `SVAGRANT_GATEWAY_PUBLIC_JWK_FILE`       | Gateway's public ES256 JWK                                              |
| `SVAGRANT_HOSPITAL_SUBJECT_KEY_FILE`     | Hospital-only secret, at least 32 bytes                                 |
| `SVAGRANT_HOSPITAL_ISSUER_JWKS_FILE`     | JSON mapping trusted issuer IDs to public JWK arrays                    |
| `SVAGRANT_ISSUER_URL`                    | Where the status list is read from: https, or http on this machine      |
| `SVAGRANT_HOSPITAL_GATEWAY_RECEIPT_URL`  | Configured gateway receipt callback                                     |
| `SVAGRANT_HOSPITAL_SERVICE_TOKEN`        | Plain outbound `sgs_` token                                             |
| `SVAGRANT_HOSPITAL_GATEWAY_TOKEN_SHA256` | SHA-256 of the inbound gateway `sgg_` token                             |
| `SVAGRANT_HOSPITAL_OFFICER_TOKEN`        | Optional `sgo_` officer secret; the assisted route exists only when set |

The gateway uses `SVAGRANT_HOSPITAL_SERVICE_TOKEN_SHA256` for the digest of
the hospital's outbound token, and `SVAGRANT_GATEWAY_HOSPITAL_TOKEN` for its
own plain outbound token. Plaintext and digest settings have different names.
Optional `SVAGRANT_HOSPITAL_SLOTS` is a comma-separated fixed slot list; the
default list is defined in `src/config.ts`.

`npm.cmd run dev-key -w services/hospital -- <new-private-jwk-path>` creates a
new key without overwriting an existing file and prints only its public JWK.
Put that public JWK in the reviewed registry. Do not print or commit private
keys, service tokens or the subject secret. Format scripts include source,
tests and manifests explicitly so local key files are never rewritten.

The gateway supplies `challenge_ref`; the challenge response contains only
`nonce`, `audience` and `expires_at`. Bindings store only the nonce SHA-256.
Presentation handling first compares the KB-JWT nonce with that hash. A missing
or different nonce gets `409 NONCE_REPLAY` and consumes nothing. A wrong
request state gets `422 STATE_MISMATCH` and also consumes nothing. With the
right nonce the service fetches the issuer's status list. If the list can't be
fetched, the answer is `503 STATUS_UNAVAILABLE`, nothing is consumed, and the
same presentation can be sent again. Then the challenge is consumed and the
shared verifier runs, so a rejected credential uses up the challenge (ADR-042).
Reissuing an unconsumed reference replaces its nonce; a consumed reference is
refused.

`POST /operations/execute` answers `200` with `FAILED` and
`PRIVATE_REFERENCE_INVALID` when the private form is missing or outdated, and
stores nothing. `GET /operations/status` answers `NOT_RECORDED` when it holds no
record of the key (ADR-047).

`npm.cmd test -w services/hospital` runs the HTTP/crypto tests without Docker.
`npm.cmd run test:db -w services/hospital` requires a hospital test database URL
in `SVAGRANT_TEST_DATABASE_URL`. Tests create fresh schemas and leave them for
the operator to remove. No database integration result is claimed while Docker
is off.
