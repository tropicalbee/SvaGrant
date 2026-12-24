// Plain words for a code, and what to do next. The code is shown beside them.

export interface Explanation {
  text: string;
  next: string;
}

// Shown instead of any "start again" advice.
export const unknownOutcome =
  "The booking may have gone through. Don't book again until the hospital confirms.";

const restart = "Press Replay and start again.";
const stopped: Explanation = {
  text: "The backend stopped answering.",
  next: "Check that the services are running, then press Replay.",
};
const expired: Explanation = { text: "The request expired.", next: restart };
const changed: Explanation = {
  text: "The permission or the request changed.",
  next: restart,
};

const explanations: Record<string, Explanation> = {
  // wallet-auth answers a locked account exactly like a wrong password.
  AUTHENTICATION_FAILED: {
    text: "Wrong password, or the account is locked.",
    next: "Check the password. After repeated failures, wait before trying again.",
  },
  LOCAL_WALLET: {
    text: "This browser's wallet did not open with that password.",
    next: "Run the setup again for a new wallet, then press Replay.",
  },
  REAUTH_REQUIRED: {
    text: "Your password check is too old.",
    next: "Enter your password again.",
  },
  SLOT_UNAVAILABLE: {
    text: "That time is already taken.",
    next: "Choose another time.",
  },
  REJECTED: {
    text: "The hospital refused the credential.",
    next: "Check that the issuer and hospital are running, then press Replay.",
  },
  RUN_ACTIVE: {
    text: "Another agent run is still going.",
    next: "Wait for it to finish, then press Replay.",
  },
  WAITING_FOR_HUMAN: expired,
  CONSENT_EXPIRED: expired,
  EXPIRED: expired,
  UNAUTHENTICATED: { text: "Your session ended.", next: restart },
  SESSION_INVALID: { text: "Your session ended.", next: restart },
  REQUEST_MISMATCH: {
    text: "The request is not the one this page describes.",
    next: restart,
  },
  POLICY_CHANGED: changed,
  POLICY_DENIED: changed,
  GRANT_REVOKED: changed,
  GRANT_CONSUMED: changed,
  CONFLICT: changed,
  CONNECTION_LOST: stopped,
  GATEWAY_UNAVAILABLE: stopped,
  UPSTREAM_ERROR: stopped,
  ISSUER_UNAVAILABLE: stopped,
};

export function explain(code: string): Explanation {
  return (
    explanations[code] ?? { text: "The run could not continue.", next: restart }
  );
}
