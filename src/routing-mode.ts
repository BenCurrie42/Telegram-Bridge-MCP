/**
 * Routing state for multi-session ambiguous message dispatch.
 *
 * Three routing models: broadcast (all sessions), governor (one designated
 * session handles ambiguous messages and delegates via route_message), and
 * pass-through (single active session, no routing logic). Targeted messages
 * (reply-to / callbacks / reactions traceable to a specific session) are
 * always delivered directly to that session without consulting the governor.
 *
 * Governor state is set automatically when a second session joins, and is
 * *self-healing* on read: if the stored governor SID is no longer a REGISTERED
 * session (it was explicitly closed, or reaped during a single-session
 * takeover) `getGovernorSid()` silently cascades to the lowest-SID registered
 * session. A registered session is NEVER demoted by inactivity or health — the
 * connected session stays primary no matter how long it goes between polls.
 *
 * Stored in-memory only; resets on MCP restart.
 */

import { listSessionSids } from "./session-manager.js";
import { dlog } from "./debug-log.js";

let _governorSid = 0;

// ---------------------------------------------------------------------------
// Accessors
// ---------------------------------------------------------------------------

export function getGovernorSid(): number {
  if (_governorSid === 0) return 0;

  const sids = listSessionSids();
  // Nothing registered to derive from (e.g. unit tests that set a governor
  // without creating sessions): trust the stored value as-is.
  if (sids.length === 0) return _governorSid;
  // Stored governor is still a registered session — keep it. We intentionally
  // do NOT consult health/freshness here: a live session that has gone quiet
  // (long local task between polls) must keep its seat.
  if (sids.includes(_governorSid)) return _governorSid;

  // Stored governor session is gone (closed or reaped): cascade to the
  // lowest-SID registered session and persist the choice.
  const next = sids[0];
  dlog("route", `governor self-heal: ${_governorSid} → ${next} (governor session no longer registered)`);
  _governorSid = next;
  return _governorSid;
}

export function setGovernorSid(sid: number): void {
  _governorSid = sid;
}

// ---------------------------------------------------------------------------
// Reset (testing only)
// ---------------------------------------------------------------------------

export function resetRoutingModeForTest(): void {
  _governorSid = 0;
}
