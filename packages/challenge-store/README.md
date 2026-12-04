# Challenge store

`createChallengeStore(pool, { verifierId, ttlSeconds, now? })` issues a random 32-byte base64url nonce and stores only its SHA-256 hash. TTL is an integer from 1 to 600 seconds. Run `migrate()` before use; migrations are idempotent. Each verifier supplies its own restricted database pool and a stable nonempty verifier ID.

`consume(nonce)` uses one conditional `UPDATE ... RETURNING` with an injected application clock. Exactly one caller can consume an unused, unexpired nonce. Unknown, expired, used, malformed and cross-verifier inputs, and database errors, all return `{ ok: false, code: "NONCE_REPLAY" }`. Expiry is exclusive. No nonce or request reference is logged or included in error messages. Storage errors during issue/migrate throw generic errors.

`npm test -w packages/challenge-store` and `test:coverage` run only the non-database tests. The latter excludes only `src/sql.ts`; these tests record issued parameters and exercise validation, not database atomicity. With PostgreSQL available, set `SVAGRANT_TEST_DATABASE_URL` to the hospital database using hospital_app and run `npm run test:db -w packages/challenge-store`. This includes all source at an 80% line floor, uses a fresh random schema and closes pools without dropping data. Missing configuration is a failure, never a skip.

The caller must consume the challenge before presentation verification. This library does not authorize disclosure, establish eligibility, or execute transactions.

`consumeHash(verifierId, nonceSha256, now)` consumes an already stored digest
through the same atomic SQL operation. The verifier must match this store's
configured verifier, the digest must be 64 lowercase hexadecimal characters,
and the supplied time must be a valid Date. Its success and rejection shapes
match `consume(nonce)`; both APIs consume the same record. A verifier using this
method must consume before parsing a presentation, then compare the KB-JWT
nonce's digest to its stored digest before calling the presentation verifier.
