// The pre-join relay check, with a pretend WebTransport.

import { test } from "node:test";
import assert from "node:assert/strict";
import { checkIsReliable, checkRelay } from "../public/meet/app/relay-check.js";

/** A WebTransport whose ready settles as told, after `ms` on a fake clock. */
function fakeTransport({ ready, ms = 0, clock }) {
  return class {
    static made = [];
    constructor(url) {
      this.url = url;
      this.closedCalls = 0;
      this.closed = new Promise(() => {});
      this.ready = ready === "hang"
        ? new Promise(() => {})
        : new Promise((resolve, reject) => setTimeout(() => {
          clock.t += ms;
          ready === "ok" ? resolve() : reject(new Error("Opening handshake failed."));
        }, 1));
      this.constructor.made.push(this);
    }
    close() {
      this.closedCalls++;
    }
  };
}

test("a relay that opens a session is reachable, and the session is closed", async () => {
  const clock = { t: 0 };
  const WT = fakeTransport({ ready: "ok", ms: 120, clock });
  assert.equal(await checkRelay("https://relay.test", { WebTransport: WT, now: () => clock.t }), "reachable");
  assert.equal(WT.made[0].url, "https://relay.test");
  assert.equal(WT.made[0].closedCalls, 1);
});

test("a quick refusal is still an answer: QUIC got through", async () => {
  const clock = { t: 0 };
  const WT = fakeTransport({ ready: "refuse", ms: 300, clock });
  assert.equal(await checkRelay("https://relay.test", { WebTransport: WT, now: () => clock.t }), "reachable");
});

test("a handshake that gives up late, or never answers, is blocked", async () => {
  const clock = { t: 0 };
  const late = fakeTransport({ ready: "refuse", ms: 9000, clock });
  assert.equal(await checkRelay("https://relay.test", { WebTransport: late, now: () => clock.t }), "blocked");
  const hang = fakeTransport({ ready: "hang", clock });
  assert.equal(await checkRelay("https://relay.test", { WebTransport: hang, timeoutMs: 20, now: () => clock.t }), "blocked");
  assert.equal(hang.made[0].closedCalls, 1);
});

test("without WebTransport or an https relay address there is nothing to check", async () => {
  assert.equal(await checkRelay("https://relay.test", { WebTransport: undefined }), "unknown");
  assert.equal(await checkRelay("", { WebTransport: class {} }), "unknown");
  assert.equal(await checkRelay("http://relay.test", { WebTransport: class {} }), "unknown");
  const throws = class {
    constructor() {
      throw new TypeError("bad URL");
    }
  };
  assert.equal(await checkRelay("https://relay.test", { WebTransport: throws }), "unknown");
});

test("the check runs only where its answer can be trusted (Chromium)", () => {
  assert.equal(checkIsReliable({ navigator: { userAgentData: { brands: [] } } }), true);
  assert.equal(checkIsReliable({ navigator: { userAgent: "Safari" } }), false);
  assert.equal(checkIsReliable({}), false);
});
