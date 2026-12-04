# Synthetic issuer

`buildIssuerApp` accepts `keyDirectory`, an optional log stream, `issuer` (default `https://issuer.synthetic.test`), `credentialTtlSeconds` (default 30 days), and an injectable `clock` returning a Date. It publishes the development public key at `/.well-known/jwks.json` and issues synthetic SD-JWT VCs at `POST /credentials`.

The request contains `profile_id` (`meera` or `tara`) and a public EC P-256 `holder_jwk`. Unknown profiles are refused, private or malformed holder keys are refused, additional fields are refused, and the request body limit is 4 KB. The response is `{ "credential": "<SD-JWT VC>" }`.

Issuance uses the pinned `@sd-jwt/sd-jwt-vc` and `@owf/crypto` packages. The seven identity claims are selectively disclosable; the issuer, credential type, issuance/expiry times and public holder binding remain issuer-signed metadata. `residential_address` is one disclosure containing `care_of`, `house`, `street`, `locality`, `vtc`, `district`, `state` and `pincode`. `age_over_18` is computed from the fixture DOB and the clock's UTC calendar date. It is not copied from the fixture's example age flag.

Profiles default to `fixtures/identities.json`. Set `SVAGRANT_ISSUER_PROFILES_FILE` to a fixture path, or pass `profilesFile` to `buildIssuerApp`; privacy tests use `fixtures/identities.test.json`. These are fictional synthetic identities, independent of UIDAI. Their 12-digit identity numbers deliberately fail Verhoeff, start with 2–9 and avoid the `9999` sandbox prefix. Startup rejects valid checksums, malformed numbers, invalid dates, genders outside `M`/`F`/`T`, malformed PIN codes and incomplete addresses. `residency_region` must equal the address state.

The exported `maskIdentityNumber("234567890124")` helper returns `"XXXX XXXX 0124"`. The hospital policy requests only name and birth date.

Only synthetic fixtures are supported. Holder authentication is not implemented in this task: this local development endpoint is not an authenticated provisioning service. The gateway and agent never take part in this credential transfer. Browser UI, wallet-auth sessions, revocation/status lists and deployment are separate tasks.
