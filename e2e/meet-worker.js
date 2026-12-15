// The site's Worker for the Meet browser test (e2e/meet.mjs), and only for
// it: never deployed.
//
// Every request is treated as one to meet.localhost, the meet host, since
// the test opens 127.0.0.1. A headless browser cannot be relied on to pass a
// real Turnstile check, so here creating a meeting skips the check.
// Everything else is the real Worker and the real MeetRoom Durable Object.

import worker, { MeetRoom } from "../worker/index.js";
import { meetingCode } from "../worker/meet.js";

export { MeetRoom };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const meetUrl = new URL(request.url);
    meetUrl.hostname = "meet.localhost";
    const meetRequest = new Request(meetUrl, request);
    if (url.pathname === "/api/meet/config") {
      const config = await (await worker.fetch(meetRequest, env, ctx)).json();
      // The page runs Turnstile's always-pass test key; its token is not checked here.
      return Response.json({ ...config, create: { turnstileSiteKey: "1x00000000000000000000AA" } });
    }
    if (url.pathname === "/api/meet" && request.method === "POST") {
      const code = meetingCode();
      const room = env.MEET_ROOM.get(env.MEET_ROOM.idFromName(code));
      await room.fetch("https://room/create", { method: "POST", headers: { "X-Meet-Code": code } });
      return Response.json({ code, url: new URL(`/${code}`, url).toString() }, { status: 201 });
    }
    const response = await worker.fetch(meetRequest, env, ctx);
    // Keep redirects on the address the test opened.
    const location = response.headers.get("Location");
    if (location?.startsWith(`${meetUrl.origin}/`)) {
      return new Response(null, { status: response.status, headers: { Location: url.origin + location.slice(meetUrl.origin.length) } });
    }
    return response;
  },
};
