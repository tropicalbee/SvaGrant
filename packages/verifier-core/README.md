# Verifier core

`verifyPresentation(presentation, expected)` verifies the current `demo.identity.v1` SD-JWT VC profile. The trust registry maps issuer IDs to arrays of public P-256 JWKs, each with a unique `kid` within that issuer. Supply a nonempty verifier audience, a nonempty request nonce, the exact required top-level claim names, and optionally a test clock.

The wrapper uses the pinned SD-JWT VC library and OWF cryptography. It fixes issuer and holder algorithms to ES256, requires issuer expiry, and always passes the expected key-binding audience and nonce. Holder proofs must be no older than five minutes and cannot be dated in the future. Claim sets must match the configured policy exactly. The holder binding must contain only its four public coordinates (`kty`, `crv`, `x`, `y`).

Success returns `{ ok: true, claims, holderJwk }`. A failure returns only `{ ok: false, code }`; no credential, claim value, key material, library error details or exception message is returned. The function does not log. Credential-supplied status URLs are unsupported and refused; configured verification never performs network discovery.

Wrong nonce, wrong presentation hash, missing key binding, an invalid signature, a disallowed algorithm, and old or future holder proofs map to `INVALID_SIGNATURE`. `VERIFIER_MISMATCH` is returned only after both signatures, presentation binding, freshness, and the required claims pass with audience as the sole failure. For the pinned library's audience error, a second verification against the claimed audience establishes those checks; that diagnostic verification can only produce a rejection. Other failures retain their normal error code.

Nonce matching is stateless here. Atomic challenge consumption and replay protection belong to P1-CHALLENGE; a caller must enforce them before treating verification as authorization. Verification alone establishes neither eligibility nor permission to perform a service transaction. Claim values remain inside the verifier service boundary and must not reach the gateway or agent.

The tests use real issuer issuance and real holder signatures. Additional adversarial fixtures are signed with real maintained library callbacks and register only their public keys with the verifier. Guard checks run on copies under `.scratch/redcheck`, including copies of the pinned library when the guard is owned by that library.
