// The Worker in front of dineshadhi.com and meet.dineshadhi.com.
//
// dineshadhi.com is the Astro site in ./dist, served exactly as before: this
// Worker hands those requests straight to the assets. The only change there
// is that /meet and /meet/<code> send people to meet.dineshadhi.com.
//
// meet.dineshadhi.com is Meet, video calls over Media over QUIC on moqqy's
// meet library (./meet.js):
//
//   GET  /                     start or join a meeting
//   GET  /join/<code>          a meeting (old /<code> and /r/<code> links redirect here)
//   /api/config, /api/meet…    the page's settings, meetings, signalling and chat
//   /meet/…, /_astro/…, icons  the page's files, from the same assets
//
// Anything else on the meet host goes to the same path on dineshadhi.com.

import { meetApi, meetConfig, parseCode } from "./meet.js";

export { MeetRoom } from "./meet.js";

/** The main site, where the meet host sends everything that is not Meet. */
const MAIN_ORIGIN = "https://dineshadhi.com";
const MEET_ORIGIN = "https://meet.dineshadhi.com";

const TURNSTILE = "https://challenges.cloudflare.com";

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

/** The meeting page in the built site (src/pages/meet/index.astro). */
export const PAGE_PATH = "/meet/";

/** A meeting's address on the meet host. */
export const callPath = (code) => `/join/${code}`;

/** Where a meeting link on the main site goes, or null if it is not one. */
export function meetRedirect(url) {
  const { pathname } = url;
  if (pathname === "/meet" || pathname === "/meet/") return `${MEET_ORIGIN}/`;
  const m = pathname.match(/^\/meet\/([^/]+)\/?$/);
  const code = m && parseCode(m[1]);
  return code ? `${MEET_ORIGIN}${callPath(code)}` : null;
}

/**
 * On the meet host: where an older or loosely typed meeting link goes, or
 * null. Meetings were at /<code> until Meet moved to /join/<code>, like
 * Moqqy Meet, whose /r/<code> links are taken too; a code typed with
 * capitals or without dashes goes to the real one.
 */
export function meetPathRedirect(pathname) {
  const m = pathname.match(/^\/(?:(join|r)\/)?([^/]+)\/?$/);
  if (!m) return null;
  const [, prefix, segment] = m;
  // Files like /favicon.jpg are never meetings.
  if (!prefix && /\.[a-z0-9]+$/i.test(segment)) return null;
  const code = parseCode(segment);
  if (!code) return null;
  return pathname === callPath(code) ? null : callPath(code);
}

/** Whether this path shows the meeting page: the home view, or /join/<anything> (the page says if it is not a meeting). */
function isMeetPage(pathname) {
  return pathname === "/" || /^\/join\/[^/]+\/?$/.test(pathname);
}

function decodes(text) {
  try {
    decodeURIComponent(text);
    return true;
  } catch {
    return false;
  }
}

async function meetHost(request, env, url, ctx) {
  const { pathname } = url;
  if (pathname === "/api/config" || pathname === "/api/meet/config") {
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "method not allowed" }, 405, { Allow: "GET" });
    return json(meetConfig(env));
  }
  // A meeting's address with a broken %-escape names no meeting.
  if (pathname.startsWith("/api/") && !decodes(pathname)) return json({ error: "not found" }, 404);
  const api = await meetApi(request, env, ctx);
  // A joined WebSocket (101) goes back as it is.
  if (api) return api.status === 101 ? api : withHeaders(api, { "Cache-Control": "no-store" });
  if (pathname.startsWith("/api/")) return json({ error: "not found" }, 404);
  const to = meetPathRedirect(pathname);
  if (to) return Response.redirect(`${url.origin}${to}${url.search}`, 301);
  if (isMeetPage(pathname)) {
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "method not allowed" }, 405, { Allow: "GET" });
    const page = await env.ASSETS.fetch(new Request(new URL(PAGE_PATH, url), { headers: request.headers }));
    return withHeaders(page, { "Cache-Control": "no-cache" });
  }
  if (isMeetAsset(pathname)) {
    const response = await env.ASSETS.fetch(request);
    const extra = pathname.startsWith("/meet/") ? { "Cache-Control": "public, max-age=300" } : {};
    return withHeaders(response, extra);
  }
  // The blog lives on the main domain.
  return Response.redirect(`${MAIN_ORIGIN}${pathname}${url.search}`, 301);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (isMeetHost(url.hostname)) return meetHost(request, env, url, ctx);
    const to = meetRedirect(url);
    if (to) return Response.redirect(to, 302);
    return env.ASSETS.fetch(request);
  },
};
