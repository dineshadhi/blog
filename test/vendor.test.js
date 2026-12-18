// public/meet/moqqy must stay an unchanged copy of moqqy's browser client
// and meet library (scripts/sync-moqqy.mjs updates it).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("public/meet/moqqy matches VENDOR.json", () => {
  const script = fileURLToPath(new URL("../scripts/sync-moqqy.mjs", import.meta.url));
  const out = execFileSync(process.execPath, [script, "--check"], { encoding: "utf8" });
  assert.match(out, /public\/meet\/moqqy is moqqy [0-9a-f]{12}/);
});
