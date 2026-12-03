# Wallet core

`WalletStore` provides headless profile creation, password unlock, encrypted credential storage, signing, locking, and connection closure. It uses the browser IndexedDB and Web Crypto APIs. Tests use real Web Crypto with fake-indexeddb as the persistence adapter.

`createProfile` returns only the public holder JWK and leaves the wallet locked. Call `unlock` before storing, listing or signing. A profile switch locks the previous profile immediately; a failed unlock also leaves it locked. `close` locks and closes the database connection. Duplicate profile creation is refused rather than replacing existing keys or credentials.

Each profile has a random 16-byte salt, PBKDF2-HMAC-SHA256 with 600,000 iterations, and an AES-GCM-256 encryption key. Each encrypted record has a fresh 12-byte IV. Authenticated data binds ciphertext to its profile and record type; credentials are also bound to their record ID. Holder private JWKs are encrypted for persistence, then imported as non-extractable ECDSA P-256 signing keys after unlock. The public API never returns a private JWK or signing-key handle.

Locking drops active key references and rejects results from operations started before the lock. It does not erase strings or results already returned to callers, and JavaScript garbage collection does not promise immediate memory zeroing. This module has one active profile per instance; browser session authentication and coordination across tabs are later tasks.

If a credential write has already committed when locking occurs, the pending call can report a locked failure even though the encrypted record exists. The caller can list it after unlocking; locking cannot undo a committed write.

All credentials must be synthetic. Password protection and non-extractability do not protect against a malicious extension, a compromised device, or same-origin script compromise. This is not hardware-backed storage or production-grade wallet security. Passwords must not be shared between adults.
