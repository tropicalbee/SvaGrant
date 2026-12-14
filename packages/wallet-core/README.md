# Wallet core

`WalletStore` provides headless profile creation, password unlock, encrypted credential storage, signing, locking, and connection closure. It uses the browser IndexedDB and Web Crypto APIs. Tests use real Web Crypto with fake-indexeddb as the persistence adapter.

`createProfile` returns only the public holder JWK and leaves the wallet locked. Call `unlock` before storing, listing or signing. A profile switch locks the previous profile immediately; a failed unlock also leaves it locked. `close` locks and closes the database connection. Duplicate profile creation is refused rather than replacing existing keys or credentials.

Each profile has a random 16-byte salt, PBKDF2-HMAC-SHA256 with 600,000 iterations, and an AES-GCM-256 encryption key. Each encrypted record has a fresh 12-byte IV. Authenticated data binds ciphertext to its profile and record type; credentials are also bound to their record ID. Holder private JWKs are encrypted for persistence, then imported as non-extractable ECDSA P-256 signing keys after unlock. The public API never returns a private JWK or signing-key handle.

Locking drops active key references and rejects results from operations started before the lock. It does not erase strings or results already returned to callers, and JavaScript garbage collection does not promise immediate memory zeroing. This module has one active profile per instance; browser session authentication and coordination across tabs are later tasks.

If a credential write has already committed when locking occurs, the pending call can report a locked failure even though the encrypted record exists. The caller can list it after unlocking; locking cannot undo a committed write.

All credentials must be synthetic. Password protection and non-extractability do not protect against a malicious extension, a compromised device, or same-origin script compromise. This is not hardware-backed storage or production-grade wallet security. Passwords must not be shared between adults.

## Issuance and presentation

`requestCredential(store, profileId, { url, identifier, preAuthorizedCode, fetch? })` exchanges the single-use code at `/token`, signs a holder-key proof bound to the issuer identifier and returned nonce, posts that proof with the access token to `/credentials`, and stores the returned credential encrypted. `buildPresentation(store, profileId, { approvedClaims, audience, nonce })` snapshots the approved claim list, requires a nonempty unique set of available selectively disclosable claims, and builds the SD-JWT with a holder-bound ES256 proof covering audience, nonce, current issuance time and presentation hash. Signing uses `WalletStore.sign`; the non-extractable private key never leaves the store.

`withUnlockedProfile` composes these asynchronous operations using public coordinates and a check of the current unlocked session. Locking or switching/re-unlocking cancels pending results; issuance checks the original session before storing a response. Public coordinates come from the authenticated decrypted holder record, not unauthenticated public metadata. Existing storage/signing APIs retain their behavior.

`sendPresentation(presentation, verifierId, trusted, fetchImpl?)` posts `{ presentation }` only to that ID's own-property URL in trusted service configuration. Unknown IDs, unsafe URL schemes, embedded URL credentials and redirects are refused. Both issuer and verifier requests use `redirect: "error"`. Transport errors return fixed messages; response bodies cannot supply another destination. Trusted URLs must be HTTP or HTTPS and carry no fragment.

This headless module accepts an already approved claim set. Wallet-auth approval validation and atomic challenge consumption join the service flow later; this function alone grants neither consent nor transaction authority. In-process tests use the actual synthetic issuer and verifier without a browser or external network.

## Sharing lock

`lockSharing(profileId)` stops the profile from building presentations. While sharing is locked, `buildPresentation` and `WalletStore.sign` throw `SharingLockedError` (code `SHARING_LOCKED`, message `Sharing locked`) before any credential is listed, decrypted, matched or signed. New credential issuance is also refused while sharing is locked because it requires a holder-key signature. `unlockSharing(profileId, password)` checks the profile password again, even right after `unlock`, and a wrong password leaves the lock on. `isSharingLocked(profileId)` reads the state of the unlocked profile.

The flag is stored inside the encrypted private-key payload of the profile record, so changing it needs the key that only the password derives. Profiles written before this feature have no flag and read as not locked. Someone who can write the browser's IndexedDB can still delete the profile or restore an older copy of the record, but cannot clear the lock without the password. The lock stops a presentation from an unlocked wallet on a shared or borrowed device. It does not defend against a compromised device, a malicious extension or same-origin script. After a consent approval, a locked wallet refuses to present and the verifier challenge is left to expire.

## Household profiles

One wallet database holds at most five profiles, the limit of the UIDAI Aadhaar App's family profiles. `createProfile` refuses the sixth with the usual `Unable to create profile`; the count and the insert share one transaction, so two concurrent creates cannot both pass at four. `listProfiles` returns the stored profile IDs, sorted, with no unlock, so a picker can show names before sign-in. Profile IDs are not secret in this design. Guardian links and minor profiles are not built (`story.md` 18.5).

Switching profile means unlocking the other one with its own password. `unlock` and `createProfile` lock the previous profile first, so its keys are dropped and anything it started that is still pending fails with `Wallet locked` and returns nothing, even if the same profile is unlocked again. A failed switch leaves no profile unlocked. This is the wallet side only: clearing a wallet-auth session on a switch belongs to the wallet UI. None of this defends against a compromised device, a malicious extension or same-origin script.
