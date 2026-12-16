import { test } from "node:test";
import assert from "node:assert/strict";
import { meetSecrets } from "../scripts/meet-secrets.mjs";

test("deploy: only Meet's secrets that are set go to the Worker, trimmed", () => {
  assert.deepEqual(
    meetSecrets({ MEET_RELAY_TOKEN: " pubsub\n", TURNSTILE_SITE_KEY: "", TURNSTILE_SECRET_KEY: "  ", CLOUDFLARE_API_TOKEN: "x" }),
    { MEET_RELAY_TOKEN: "pubsub" },
  );
  assert.deepEqual(meetSecrets({}), {});
  assert.deepEqual(
    meetSecrets({ MEET_RELAY_TOKEN: "a", TURNSTILE_SITE_KEY: "b", TURNSTILE_SECRET_KEY: "c" }),
    { MEET_RELAY_TOKEN: "a", TURNSTILE_SITE_KEY: "b", TURNSTILE_SECRET_KEY: "c" },
  );
});
