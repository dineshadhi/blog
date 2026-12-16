// Writes Meet's secrets that are set in this process's environment to a JSON
// file for `wrangler secret bulk`, and prints how many it wrote. Used by the
// deploy job in .github/workflows/check.yml. A secret that is unset or blank
// is left out, so it never overwrites the Worker's copy with nothing.
//
//   node scripts/meet-secrets.mjs <file>

import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MEET_SECRETS = ["MEET_RELAY_TOKEN", "TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"];

export function meetSecrets(env) {
  const set = {};
  for (const name of MEET_SECRETS) {
    const value = String(env[name] ?? "").trim();
    if (value) set[name] = value;
  }
  return set;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node scripts/meet-secrets.mjs <file>");
    process.exit(2);
  }
  const set = meetSecrets(process.env);
  writeFileSync(file, JSON.stringify(set), { mode: 0o600 });
  console.error(Object.keys(set).length ? `Sending to the Worker: ${Object.keys(set).join(", ")}` : "No Meet secrets set.");
  console.log(Object.keys(set).length);
}
