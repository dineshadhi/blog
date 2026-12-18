// Meet's Worker under Node, with stand-ins for the Workers runtime: the
// page and its redirects, /api/config, starting a meeting after a Turnstile
// check, joining (the relay URL and the namespace reach the room), and
// meetings made before Meet moved onto moqqy's meet library. The library's
// own room logic is tested in moqqy; e2e/meet.mjs runs all of it for real.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { meetPathRedirect } from "../worker/index.js";
import { CODE_PATTERN, MeetRoom, meetConfig, meetRelayUrl, parseCode, relayToken } from "../worker/meet.js";
import { MemoryStorage } from "../public/meet/moqqy/meet/server/memory.js";

// --- Workers runtime stand-ins -------------------------------------------

class FakeSocket {
  constructor() {
    this.readyState = 1;
    this.attachment = null;
    this.got = [];
    this.closedWith = null;
  }
  accept() {}
  send(text) {
    this.got.push(JSON.parse(text));
  }
  close(code, reason) {
    this.readyState = 3;
    this.closedWith ??= { code, reason };
  }
  serializeAttachment(v) {
    this.attachment = structuredClone(v);
  }
  deserializeAttachment() {
    return structuredClone(this.attachment);
  }
  last(type) {
    return this.got.filter((m) => m.type === type).at(-1);
  }
}

const RealResponse = globalThis.Response;
before(() => {
  globalThis.WebSocketPair = class {
    constructor() {
      this[0] = new FakeSocket();
      this[1] = new FakeSocket();
    }
  };
  // The Workers runtime allows status 101 with a webSocket; Node's Response does not.
  globalThis.Response = class extends RealResponse {
    constructor(body, init = {}) {
      super(body, init.status === 101 ? { ...init, status: 200 } : init);
      if (init.status === 101) {
        Object.defineProperty(this, "status", { value: 101 });
        this.webSocket = init.webSocket;
      }
    }
  };
});
after(() => {
  delete globalThis.WebSocketPair;
  globalThis.Response = RealResponse;
});

/** A SQLite-backed Durable Object's storage: the key-value calls, and `sql` beside them. */
function sqliteStorage() {
  const storage = new MemoryStorage();
  const db = new DatabaseSync(":memory:");
  storage.sql = {
    exec(query, ...params) {
      const stmt = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows };
      }
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };
  return storage;
}

function fakeCtx(storage = sqliteStorage()) {
  const sockets = [];
  return {
    storage,
    sockets,
    acceptWebSocket: (ws) => sockets.push(ws),
    getWebSockets: () => sockets,
    setWebSocketAutoResponse() {},
  };
}

const assets = {
  fetch: async (request) => new Response(`asset ${new URL(request.url).pathname}`, { headers: { "Content-Type": "text/html" } }),
};

/** An env whose Durable Object namespace holds real MeetRooms. */
function makeEnv(vars = {}) {
  const objects = new Map();
  const env = {
    ASSETS: assets,
    MEET_RELAY_BASE: "https://relay.example/",
    MEET_RELAY_TOKEN: " pubsub\n",
    TURNSTILE_SITE_KEY: "site-key",
    TURNSTILE_SECRET_KEY: "secret-key",
    ...vars,
    MEET_ROOM: {
      idFromName: (name) => name,
      get(id) {
        if (!objects.has(id)) objects.set(id, new MeetRoom(fakeCtx(), env));
        const object = objects.get(id);
        return { fetch: (input, init) => object.fetch(input instanceof Request ? input : new Request(input, init)) };
      },
    },
  };
  env.objects = objects;
  return env;
}

const MEET = "https://meet.dineshadhi.com";
const call = (env, path, init) => worker.fetch(new Request(`${MEET}${path}`, init), env, {});
const start = (env, body = { turnstile: "token" }) =>
  call(env, "/api/meet", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** Turnstile's siteverify, answered here. */
async function withSiteverify(answer, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://challenges.cloudflare.com/turnstile/v0/siteverify")) {
      calls.push(init);
      return RealResponse.json(answer);
    }
    return real(url, init);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = real;
  }
}

/** Starts a meeting with a passing check; returns its code. */
async function newMeeting(env) {
  return withSiteverify({ success: true, action: "create-meeting" }, async () => {
    const r = await start(env);
    assert.equal(r.status, 201);
    return (await r.json()).room;
  });
}

/** Joins a meeting as one person; returns their socket after the welcome. */
async function join(env, code, name) {
  const r = await call(env, `/api/meet/${code}/ws`, { headers: { Upgrade: "websocket", "Sec-WebSocket-Key": "abc" } });
  assert.equal(r.status, 101);
  const object = env.objects.get(code);
  const ws = object.ctx.sockets.at(-1);
  await object.webSocketMessage(ws, JSON.stringify({ type: "hello", name }));
  return ws;
}

// --- Codes and the relay --------------------------------------------------

test("typed codes and links become the code", () => {
  assert.equal(parseCode("kfr-tmb-wad"), "kfr-tmb-wad");
  assert.equal(parseCode("  KFR TMB WAD "), "kfr-tmb-wad");
  assert.equal(parseCode("https://meet.dineshadhi.com/join/kfr-tmb-wad?x=1"), "kfr-tmb-wad");
  assert.equal(parseCode("https://meet.dineshadhi.com/kfr-tmb-wad"), "kfr-tmb-wad");
  assert.equal(parseCode("kfr-tmb-wa"), null);
  assert.equal(parseCode(""), null);
});

test("the relay token is cleaned up, and the relay URL is the base plus the token", () => {
  assert.equal(relayToken('  "Bearer abc"  '), "abc");
  assert.equal(relayToken("https://draft-18.cloudflare.mediaoverquic.com/tok3n/"), "tok3n");
  assert.equal(meetRelayUrl({ MEET_RELAY_BASE: "https://relay.example/", MEET_RELAY_TOKEN: " t\n" }), "https://relay.example/t");
  assert.equal(meetRelayUrl({ MEET_RELAY_TOKEN: "t" }), "https://draft-18.cloudflare.mediaoverquic.com/t");
  assert.equal(meetRelayUrl({}), null);
});

// --- The page and its addresses ---------------------------------------------

test("meet host: the page at / and at /join/<code>, with Meet's headers", async () => {
  const env = makeEnv();
  for (const path of ["/", "/join/kfr-tmb-wad", "/join/not-a-meeting"]) {
    const r = await call(env, path);
    assert.equal(r.status, 200, path);
    assert.equal(await r.text(), "asset /meet/", path);
    assert.match(r.headers.get("Content-Security-Policy"), /script-src 'self' https:\/\/challenges\.cloudflare\.com/);
    assert.equal(r.headers.get("Cache-Control"), "no-cache");
  }
  assert.equal((await call(env, "/join/kfr-tmb-wad", { method: "POST" })).status, 405);
});

test("meet host: older and loosely typed meeting links go to /join/<code>", async () => {
  const env = makeEnv();
  for (const [path, to] of [
    ["/kfr-tmb-wad", "/join/kfr-tmb-wad"],
    ["/KFRTMBWAD?x=1", "/join/kfr-tmb-wad?x=1"],
    ["/r/kfr-tmb-wad", "/join/kfr-tmb-wad"],
    ["/join/KFR-TMB-WAD/", "/join/kfr-tmb-wad"],
  ]) {
    const r = await call(env, path);
    assert.equal(r.status, 301, path);
    assert.equal(r.headers.get("Location"), `${MEET}${to}`, path);
  }
  assert.equal(meetPathRedirect("/join/kfr-tmb-wad"), null);
  assert.equal(meetPathRedirect("/favicon.jpg"), null);
});

test("meet host: the page's files are served, the blog's pages go to dineshadhi.com", async () => {
  const env = makeEnv();
  assert.equal(await (await call(env, "/meet/app/meet.js")).text(), "asset /meet/app/meet.js");
  assert.equal(await (await call(env, "/meet/moqqy/meet/index.js")).text(), "asset /meet/moqqy/meet/index.js");
  assert.equal(await (await call(env, "/_astro/global.abc.css")).text(), "asset /_astro/global.abc.css");
  const blog = await call(env, "/posts/sansio/?a=1");
  assert.equal(blog.status, 301);
  assert.equal(blog.headers.get("Location"), "https://dineshadhi.com/posts/sansio/?a=1");
  assert.equal((await call(env, "/api/nothing")).status, 404);
  assert.equal((await call(env, "/api/meet/%zz")).status, 404, "a broken escape names no meeting");
});

test("main site: served as before, with /meet links sent to the meet host", async () => {
  const env = makeEnv();
  const home = await worker.fetch(new Request("https://dineshadhi.com/"), env, {});
  assert.equal(await home.text(), "asset /");
  assert.equal(home.headers.get("Content-Security-Policy"), null, "the blog's headers are left alone");
  for (const [path, to] of [
    ["/meet", `${MEET}/`],
    ["/meet/", `${MEET}/`],
    ["/meet/kfr-tmb-wad", `${MEET}/join/kfr-tmb-wad`],
    ["/meet/KFRTMBWAD", `${MEET}/join/kfr-tmb-wad`],
  ]) {
    const r = await worker.fetch(new Request(`https://dineshadhi.com${path}`), env, {});
    assert.equal(r.status, 302, path);
    assert.equal(r.headers.get("Location"), to, path);
  }
  const api = await worker.fetch(new Request("https://dineshadhi.com/api/config"), env, {});
  assert.equal(await api.text(), "asset /api/config", "no Meet API on the main host");
});

// --- Settings, starting and joining ----------------------------------------

test("GET /api/config says what works, and holds no secrets", async () => {
  const env = makeEnv();
  const r = await call(env, "/api/config");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Cache-Control"), "no-store");
  const body = await r.json();
  assert.deepEqual(body, {
    features: ["chat", "screen", "hand"],
    create: "turnstile",
    turnstileSiteKey: "site-key",
    maxParticipants: 0,
    media: true,
  });
  assert.ok(!JSON.stringify(body).includes("pubsub") && !JSON.stringify(body).includes("secret-key"));
  assert.deepEqual(await (await call(env, "/api/meet/config")).json(), body, "the older address answers the same");
  assert.equal((await call(env, "/api/config", { method: "POST" })).status, 405);
  assert.deepEqual(meetConfig({}), { features: ["chat", "screen", "hand"], create: "closed", turnstileSiteKey: "", maxParticipants: 0, media: false });
});

test("starting a meeting needs a passing Turnstile check with the create action", async () => {
  const env = makeEnv();
  await withSiteverify({ success: true, action: "create-meeting" }, async (calls) => {
    const r = await start(env);
    assert.equal(r.status, 201);
    const { room } = await r.json();
    assert.match(room, CODE_PATTERN);
    assert.equal(calls.length, 1);
    assert.deepEqual(await (await call(env, `/api/meet/${room}`)).json(), { exists: true, count: 0, people: [], relay: "https://relay.example/pubsub" }, "the info gives the relay URL, so the joining page can open it first");
  });
  await withSiteverify({ success: true, action: "publish" }, async () => {
    assert.equal((await start(env)).status, 403, "a token made for another action starts nothing");
  });
  await withSiteverify({ success: false }, async (calls) => {
    assert.equal((await start(env)).status, 403);
    assert.equal((await start(env, {})).status, 403, "no token");
    assert.equal(calls.length, 1, "no token is never sent to Turnstile");
  });
  await withSiteverify({ success: true }, async () => {
    assert.equal((await start(makeEnv({ TURNSTILE_SECRET_KEY: undefined }))).status, 403, "without both keys nobody starts meetings");
  });
  assert.equal((await call(env, "/api/meet")).status, 405);
});

test("joining hands out the relay URL and this site's namespace", async () => {
  const env = makeEnv();
  const code = await newMeeting(env);
  const ada = await join(env, code, "Ada");
  const welcome = ada.last("welcome");
  assert.equal(welcome.relay, "https://relay.example/pubsub");
  assert.equal(welcome.namespace, `dineshadhi/meet/${code}`);
  const bob = await join(env, code, "Bob");
  assert.deepEqual(bob.last("welcome").peers.map((p) => p.name), ["Ada"]);
  assert.deepEqual(await (await call(env, `/api/meet/${code}`)).json(), { exists: true, count: 2, people: ["Ada", "Bob"], relay: "https://relay.example/pubsub" });
});

test("without a relay token, meetings have chat but no video", async () => {
  const env = makeEnv({ MEET_RELAY_TOKEN: undefined });
  assert.equal((await (await call(env, "/api/config")).json()).media, false);
  const code = await newMeeting(env);
  const ada = await join(env, code, "Ada");
  assert.ok(!ada.last("welcome").relay);
});

test("a meeting that was never made cannot be joined", async () => {
  const env = makeEnv();
  assert.deepEqual(await (await call(env, "/api/meet/kfr-tmb-wad")).json(), { exists: false });
  assert.equal((await call(env, "/api/meet/kfr-tmb-wad/ws")).status, 426, "only a WebSocket joins");
  assert.equal((await call(env, "/api/meet/abc/ws")).status, 404);
});

// --- Meetings from before the library ---------------------------------------

/** A meeting as the old room kept it: its own SQLite tables. */
function oldMeeting(code, { used = Date.now() - 60_000 } = {}) {
  const storage = sqliteStorage();
  const sql = storage.sql;
  sql.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE chat (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'text', sender TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE leaving (id TEXT PRIMARY KEY, name TEXT NOT NULL, at INTEGER NOT NULL)`);
  for (const [k, v] of [["code", code], ["created", used - 1000], ["used", used]]) sql.exec(`INSERT INTO meta (key, value) VALUES (?, ?)`, k, String(v));
  sql.exec(`INSERT INTO chat (at, sender, name, text) VALUES (?, ?, ?, ?)`, used, "x", "Ada", "hello");
  return storage;
}

const tables = (storage) => storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray().map((r) => r.name).filter((n) => !n.startsWith("sqlite_"));

test("a meeting made before the library keeps working at its link", async () => {
  const env = makeEnv();
  const used = Date.now() - 60_000;
  const storage = oldMeeting("kfr-tmb-wad", { used });
  env.objects.set("kfr-tmb-wad", new MeetRoom(fakeCtx(storage), env));
  assert.deepEqual(await (await call(env, "/api/meet/kfr-tmb-wad")).json(), { exists: true, count: 0, people: [], relay: "https://relay.example/pubsub" });
  assert.deepEqual(tables(storage), [], "the old tables are gone");
  assert.equal(await storage.get("meta:room"), "kfr-tmb-wad");
  assert.equal(await storage.get("meta:used"), used, "it keeps its last use, so it is still cleared on time");
  assert.ok(await storage.getAlarm(), "and its clean-up is scheduled");
  const ada = await join(env, "kfr-tmb-wad", "Ada");
  assert.equal(ada.last("welcome").namespace, "dineshadhi/meet/kfr-tmb-wad");
});

test("an old meeting's alarm moves it over too", async () => {
  const env = makeEnv();
  const storage = oldMeeting("kfr-tmb-wad");
  const room = new MeetRoom(fakeCtx(storage), env);
  await room.alarm();
  assert.deepEqual(tables(storage), []);
  assert.equal(await storage.get("meta:room"), "kfr-tmb-wad");
});

test("a room with no old tables is left as it is", async () => {
  const env = makeEnv();
  const storage = sqliteStorage();
  const room = new MeetRoom(fakeCtx(storage), env);
  const r = await room.fetch(new Request("https://room/info"));
  assert.deepEqual(await r.json(), { exists: false });
  assert.equal(await storage.get("meta:room"), undefined);
});
