import { describe, expect, test } from "vitest";

import {
  initialState,
  placesOf,
  sharedLine,
  walletReducer,
  type Action,
  type WalletState,
} from "./wallet-data";

const run = (...actions: Action[]): WalletState =>
  actions.reduce(walletReducer, initialState);

const takeBack: Action[] = [{ type: "ask-take-back" }, { type: "take-back" }];

describe("wallet reducer", () => {
  test("allow is refused while sharing is locked", () => {
    const locked = run({ type: "lock" });
    expect(walletReducer(locked, { type: "allow" })).toBe(locked);
  });

  test("allow is refused after the permission is taken back", () => {
    const revoked = run(...takeBack);
    expect(revoked.grant).toBe("revoked");
    expect(walletReducer(revoked, { type: "allow" })).toBe(revoked);
  });

  test("allowing updates the shared details and the summary line", () => {
    expect(placesOf(initialState.history, "full_name")).toEqual([
      "Demo Hospital, 24 Dec",
    ]);
    expect(sharedLine(initialState.history)).toBe(
      "Two details shared, once, with Demo Hospital.",
    );
    const { history, request } = run({ type: "allow" });
    expect(request).toBe("allowed");
    for (const field of ["full_name", "date_of_birth"] as const)
      expect(placesOf(history, field)).toEqual([
        "Demo Hospital, 24 Dec, twice",
      ]);
    expect(placesOf(history, "address")).toEqual([]);
    expect(sharedLine(history)).toBe(
      "Two details shared, twice, with Demo Hospital.",
    );
  });

  test("taking back needs the confirm step", () => {
    expect(walletReducer(initialState, { type: "take-back" })).toBe(
      initialState,
    );
    const asking = run({ type: "ask-take-back" });
    expect(asking.grant).toBe("asking");
    expect(asking.history).toBe(initialState.history);
    const revoked = walletReducer(asking, { type: "take-back" });
    expect(revoked.grant).toBe("revoked");
    expect(revoked.history[0]?.event).toBe("GRANT_REVOKED");
  });

  test("asking and keeping cannot restore a permission taken back", () => {
    const revoked = run(...takeBack);
    expect(walletReducer(revoked, { type: "ask-take-back" })).toBe(revoked);
    expect(walletReducer(revoked, { type: "keep" })).toBe(revoked);
    expect(walletReducer(initialState, { type: "keep" })).toBe(initialState);
  });

  test("switching to Tara cancels an open take-back question", () => {
    const tara = run(
      { type: "ask-take-back" },
      { type: "ask-password", prompt: "tara" },
      { type: "password" },
    );
    expect(tara.open).toBe("tara");
    expect(tara.grant).toBe("active");
    expect(walletReducer(tara, { type: "take-back" })).toBe(tara);
  });

  test("reset restores the start", () => {
    const changed = run(
      { type: "allow" },
      ...takeBack,
      { type: "invitation", answer: "accepted" },
      { type: "show-all" },
      { type: "lock" },
    );
    const reset = walletReducer(changed, { type: "reset" });
    // Only the announcement and the focus move on.
    expect(reset).toEqual({
      ...initialState,
      said: reset.said,
      focus: { id: "wallet-title", n: changed.focus.n + 1 },
    });
  });
});
