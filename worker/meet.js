// Meet: video calls at meet.dineshadhi.com.
//
// Built on moqqy's meet library (public/meet/moqqy/meet, a copy of
// web/src/meet in github.com/dineshadhi/moqqy), the same library Moqqy Meet
// (github.com/dineshadhi/moqqy-meet) runs on. The library does the call:
//
//   - MeetRoom, one Durable Object per meeting, named by its code. It says
//     who is in the call, their camera, microphone and raised hand, which
//     tracks each person publishes, and keeps the chat.
//   - Pictures and sound never go through it. They go over MoQ through the
//     relay, under
//
//       meeting namespace      dineshadhi/meet/<code>
//       one person's namespace dineshadhi/meet/<code>/<person>
//
// This file only sets it up for this site:
//
//   GET  /api/config           the page's settings: whether video is on, who
//                              may start a meeting, the relay's address
//   POST /api/meet             start a meeting, after a Turnstile check
//   GET  /api/meet/<code>      whether the meeting exists, and who is in it
//   GET  /api/meet/<code>/ws   join: the meeting's WebSocket
//
// Copyright the moqqy authors. Licensed under MIT OR Apache-2.0.

import { createMeetHandler, createMeetRoom } from "../public/meet/moqqy/meet/server/cloudflare.js";
import { CODE_PATTERN, parseCode } from "../public/meet/moqqy/meet/codes.js";

export { CODE_PATTERN, parseCode };

/** The MoQ namespace every meeting lives under, on the relay. */
export const NAMESPACE_PREFIX = "dineshadhi/meet";

/** The Turnstile action a meeting's check must carry. */
export const CREATE_ACTION = "create-meeting";

const LibraryRoom = createMeetRoom({ namespacePrefix: NAMESPACE_PREFIX });

/**
 * The library's room, plus one step for meetings made before it: those kept
 * their state in SQLite tables of their own (meta, chat, leaving). The first
 * time such a meeting is used, it is made again in the library's storage
 * under the same code, so its link keeps working, and the old tables are
 * dropped. Its old chat is not carried over.
 */
export class MeetRoom extends LibraryRoom {
  async fetch(request) {
    await this.adoptOldMeeting();
    return super.fetch(request);
  }

  async alarm() {
    await this.adoptOldMeeting();
    return super.alarm();
  }

  async adoptOldMeeting() {
    if (this.adopted) return;
    this.adopted = true;
    const sql = this.ctx.storage.sql;
    if (!sql) return;
    const hasTable = (name) => sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, name).toArray().length > 0;
    if (!hasTable("meta")) return;
    const rows = Object.fromEntries(sql.exec(`SELECT key, value FROM meta`).toArray().map((r) => [r.key, r.value]));
    if (rows.created !== undefined && CODE_PATTERN.test(rows.code ?? "") && !(await this.core.exists())) {
      await this.core.create(rows.code);
      const used = Number(rows.used);
      if (Number.isFinite(used) && used > 0) {
        await this.ctx.storage.put("meta:used", used);
        await this.core.schedule();
      }
    }
    for (const table of ["meta", "chat", "leaving"]) sql.exec(`DROP TABLE IF EXISTS ${table}`);
  }
}

/**
 * A relay token as pasted into a Worker secret, cleaned up: surrounding
 * whitespace and quotes removed, a "Bearer " prefix dropped, and a whole
 * relay URL cut down to the token after its last slash.
 */
export function relayToken(value) {
  let token = String(value ?? "").trim().replace(/^["']|["']$/g, "").trim();
  token = token.replace(/^bearer\s+/i, "");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) token = token.replace(/\/+$/, "").split("/").pop();
  return token;
}

const DEFAULT_RELAY = "https://draft-18.cloudflare.mediaoverquic.com";

/**
 * The relay URL Meet hands to everyone in a call, for publishing and
 * subscribing: MEET_RELAY_BASE (a var) plus the MEET_RELAY_TOKEN secret.
 * Without the token, meetings still have chat but no video or sound.
 */
export function meetRelayUrl(env) {
  const token = relayToken(env.MEET_RELAY_TOKEN);
  if (!token) return null;
  const base = String(env.MEET_RELAY_BASE || DEFAULT_RELAY).trim().replace(/\/+$/, "");
  return `${base}/${encodeURIComponent(token)}`;
}

/** The Turnstile site key when both Turnstile keys are set, else null: then nobody can start a meeting. */
function turnstileSiteKey(env) {
  const site = String(env.TURNSTILE_SITE_KEY ?? "").trim();
  const secret = String(env.TURNSTILE_SECRET_KEY ?? "").trim();
  return site && secret ? site : null;
}

/** What the page is told (GET /api/config). No secrets: the relay's token stays here. */
export function meetConfig(env) {
  const site = turnstileSiteKey(env);
  const relay = meetRelayUrl(env);
  return {
    features: ["chat", "screen", "hand"],
    create: site ? "turnstile" : "closed",
    turnstileSiteKey: site ?? "",
    maxParticipants: 0,
    media: relay !== null,
    // For the check before joining that the network lets QUIC through.
    relayOrigin: relay ? new URL(relay).origin : "",
  };
}

/** Checks a Turnstile token for starting a meeting. */
export async function verifyTurnstile(env, token, ip, fetchFn = fetch) {
  if (!token || token.length > 2048) return false;
  const form = new FormData();
  form.append("secret", String(env.TURNSTILE_SECRET_KEY).trim());
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  try {
    const r = await fetchFn("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const outcome = await r.json();
    // Cloudflare's test keys report no action, so only a different one fails.
    return outcome.success === true && (!outcome.action || outcome.action === CREATE_ACTION);
  } catch {
    return false;
  }
}

/** Whether this request may start a meeting: it must carry a passing Turnstile check. */
export async function mayCreate(request, env, fetchFn = fetch) {
  if (!turnstileSiteKey(env)) return false;
  const body = await request.json().catch(() => null);
  const token = body && typeof body.turnstile === "string" ? body.turnstile : "";
  return verifyTurnstile(env, token, request.headers.get("CF-Connecting-IP") || "", fetchFn);
}

/** The library's /api/meet routes, with this site's relay and create check. */
export const meetApi = createMeetHandler({
  relayUrl: (env) => meetRelayUrl(env),
  authorizeCreate: (request, env) => mayCreate(request, env),
});
