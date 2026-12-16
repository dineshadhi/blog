// The Worker in front of dineshadhi.com and meet.dineshadhi.com.
//
// dineshadhi.com is the Astro site in ./dist, served exactly as before: this
// Worker hands those requests straight to the assets. The only change there
// is that /meet and /meet/<code> send people to meet.dineshadhi.com.
//
// meet.dineshadhi.com is Meet, video calls over Media over QUIC (./meet.js):
//
//   GET  /                     start or join a meeting
//   GET  /<code>               a meeting
//   /api/meet…                 meetings, signalling and chat (./meet.js)
//   /meet/…, /_astro/…, icons  the page's files, from the same assets
//
// Anything else on the meet host goes to the same path on dineshadhi.com.

import { CODE_PATTERN, CREATE_ACTION, meetFetch } from "./meet.js";

export { MeetRoom } from "./meet.js";

/** The main site, where the meet host sends everything that is not Meet. */
const MAIN_ORIGIN = "https://dineshadhi.com";
const MEET_ORIGIN = "https://meet.dineshadhi.com";

const DEFAULT_RELAY = "https://draft-18.cloudflare.mediaoverquic.com";
const TURNSTILE = "https://challenges.cloudflare.com";
const SITEVERIFY = `${TURNSTILE}/turnstile/v0/siteverify`;

// Only for Meet's responses. The blog's pages keep the headers they had.
const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'self'",
    // Turnstile's script and its challenge frame, only for creating a meeting.
    `script-src 'self' ${TURNSTILE}`,
    `frame-src ${TURNSTILE}`,
    "style-src 'self'",
    "img-src 'self' data:",
    // WebTransport to the relay, and the room's WebSocket.
    "connect-src 'self' https: wss:",
    "media-src 'self' blob: mediastream:",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; "),
  "Permissions-Policy": "camera=(self), microphone=(self), display-capture=(self), geolocation=()",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Opener-Policy": "same-origin",
};

function withHeaders(response, extra = {}) {
  const r = new Response(response.body, response);
  for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...extra })) r.headers.set(k, v);
  return r;
}

function json(body, status = 200, extra = {}) {
  return withHeaders(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    }),
    extra,
  );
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

async function verifyTurnstile(env, token, ip) {
  const form = new FormData();
  form.append("secret", String(env.TURNSTILE_SECRET_KEY).trim());
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  try {
    const r = await fetch(SITEVERIFY, { method: "POST", body: form });
    const outcome = await r.json();
    // Cloudflare's test keys report no action, so only a different one fails.
    return outcome.success === true && (!outcome.action || outcome.action === CREATE_ACTION);
  } catch {
    return false;
  }
}

function meetTools(env) {
  return {
    json,
    page: (response) => withHeaders(response, { "Cache-Control": "no-cache" }),
    relayUrl: () => meetRelayUrl(env),
    // Creating a meeting needs the Turnstile keys; joining one never does.
    createCheck: () => (env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY ? String(env.TURNSTILE_SITE_KEY).trim() : null),
    verify: (token, ip) => verifyTurnstile(env, token, ip),
  };
}

/** meet.dineshadhi.com, or meet.localhost under `wrangler dev`. */
export function isMeetHost(hostname) {
  return hostname.startsWith("meet.");
}

/** Files the meeting page loads, which the meet host serves itself. */
function isMeetAsset(pathname) {
  return (
    pathname.startsWith("/meet/") ||
    pathname.startsWith("/_astro/") ||
    ["/favicon.jpg", "/favicon.svg", "/apple-touch-icon.png", "/robots.txt"].includes(pathname)
  );
}

/** Where a meeting link on the main site goes, or null if it is not one. */
export function meetRedirect(url) {
  const { pathname } = url;
  if (pathname === "/meet" || pathname === "/meet/") return `${MEET_ORIGIN}/`;
  const m = pathname.match(/^\/meet\/([a-z-]+)\/?$/);
  if (m && CODE_PATTERN.test(m[1])) return `${MEET_ORIGIN}/${m[1]}`;
  return null;
}

async function meetHost(request, env, url) {
  const meet = await meetFetch(request, env, url, meetTools(env));
  if (meet) return meet;
  if (url.pathname.startsWith("/api/")) return json({ error: "not found" }, 404);
  if (isMeetAsset(url.pathname)) {
    const response = await env.ASSETS.fetch(request);
    const extra = url.pathname.startsWith("/meet/") ? { "Cache-Control": "public, max-age=300" } : {};
    return withHeaders(response, extra);
  }
  // The blog lives on the main domain.
  return Response.redirect(`${MAIN_ORIGIN}${url.pathname}${url.search}`, 301);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (isMeetHost(url.hostname)) return meetHost(request, env, url);
    const to = meetRedirect(url);
    if (to) return Response.redirect(to, 302);
    return env.ASSETS.fetch(request);
  },
};
