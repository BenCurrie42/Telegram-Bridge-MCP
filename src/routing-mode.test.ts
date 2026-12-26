import { describe, it, expect, beforeEach } from "vitest";
import {
  setGovernorSid,
  getGovernorSid,
  resetRoutingModeForTest,
} from "./routing-mode.js";
import {
  createSession,
  markUnhealthy,
  closeSession,
  resetSessions,
} from "./session-manager.js";

describe("routing-mode", () => {
  beforeEach(() => {
    resetRoutingModeForTest();
    resetSessions();
  });

  it("defaults to no governor (0)", () => {
    expect(getGovernorSid()).toBe(0);
  });

  it("sets and gets governor SID", () => {
    setGovernorSid(3);
    expect(getGovernorSid()).toBe(3);
  });

  it("updates governor SID", () => {
    setGovernorSid(1);
    setGovernorSid(5);
    expect(getGovernorSid()).toBe(5);
  });

  it("clears governor SID when set to 0", () => {
    setGovernorSid(3);
    setGovernorSid(0);
    expect(getGovernorSid()).toBe(0);
  });

  it("resets to default (no governor)", () => {
    setGovernorSid(2);
    resetRoutingModeForTest();
    expect(getGovernorSid()).toBe(0);
  });

  describe("self-heal on read", () => {
    it("keeps the stored governor when it is still a registered session", () => {
      createSession("A"); // sid 1
      const b = createSession("B"); // sid 2
      setGovernorSid(b.sid);
      expect(getGovernorSid()).toBe(b.sid);
    });

    it("cascades to the lowest registered session when the governor was removed", () => {
      const a = createSession("A"); // sid 1
      const b = createSession("B"); // sid 2
      setGovernorSid(b.sid);
      // b is closed/reaped — its session record is removed.
      closeSession(b.sid);
      // Cascades to the only remaining registered session.
      expect(getGovernorSid()).toBe(a.sid);
    });

    it("does NOT demote a registered governor that the health check marked unhealthy", () => {
      const a = createSession("A"); // sid 1
      const b = createSession("B"); // sid 2
      setGovernorSid(b.sid);
      markUnhealthy(b.sid);
      // b is still registered (just quiet) — it keeps the governor seat.
      // "Stay alive no matter what": inactivity/health never demotes.
      expect(getGovernorSid()).toBe(b.sid);
      expect(a.sid).toBe(1);
    });

    it("trusts the stored value when no sessions are registered", () => {
      // Unit-test / bootstrap case: nothing to derive from.
      setGovernorSid(42);
      expect(getGovernorSid()).toBe(42);
    });

    it("holds the seat even when every session is marked unhealthy", () => {
      const a = createSession("A");
      const b = createSession("B");
      setGovernorSid(b.sid);
      markUnhealthy(a.sid);
      markUnhealthy(b.sid);
      // Both still registered — governor unchanged.
      expect(getGovernorSid()).toBe(b.sid);
    });
  });
});
