#!/usr/bin/env node
// Keeps public/meet/moqqy a byte-for-byte copy of moqqy's browser client
// (web/src in github.com/dineshadhi/moqqy, including meet/, the video call
// library Meet on meet.dineshadhi.com is built on) at one commit.
//
// From moqqy-meet (github.com/dineshadhi/moqqy-meet), with the folder moved.
//
//   node scripts/sync-moqqy.mjs <moqqy checkout> [--path <dir>]
//        copy from a checkout and record its commit; --path is where the
//        client lives inside moqqy (default: the path in VENDOR.json)
//   node scripts/sync-moqqy.mjs --check       the files match public/meet/moqqy/VENDOR.json
//   node scripts/sync-moqqy.mjs --upstream    ...and match moqqy on GitHub at that commit
//
// Copyright the moqqy authors. Licensed under MIT OR Apache-2.0.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile, copyFile, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = join(ROOT, "public", "meet", "moqqy");
const MANIFEST = join(VENDOR, "VENDOR.json");
const REPOSITORY = "dineshadhi/moqqy";
const DEFAULT_PATH = "web/src";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Every file under dir, as forward-slash paths relative to it, sorted. */
async function walk(dir, skip = () => false) {
  const out = [];
  async function visit(d) {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      const rel = relative(dir, full).split(sep).join("/");
      if (skip(rel)) continue;
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) out.push(rel);
    }
  }
  await visit(dir);
  return out.sort();
}

const vendoredFiles = () => walk(VENDOR, (rel) => rel === "VENDOR.json");
const readManifest = async () => JSON.parse(await readFile(MANIFEST, "utf8"));

async function check({ upstream = false } = {}) {
  const manifest = await readManifest();
  const problems = [];
  const files = await vendoredFiles();
  const listed = Object.keys(manifest.files).sort();
  const extra = files.filter((f) => !listed.includes(f));
  const missing = listed.filter((f) => !files.includes(f));
  if (extra.length) problems.push(`public/meet/moqqy has files VENDOR.json does not list: ${extra.join(", ")}`);
  if (missing.length) problems.push(`VENDOR.json lists files public/meet/moqqy does not have: ${missing.join(", ")}`);
  for (const [name, hash] of Object.entries(manifest.files)) {
    const bytes = await readFile(join(VENDOR, name)).catch(() => null);
    if (!bytes) continue;
    if (sha256(bytes) !== hash) problems.push(`${name} was changed: public/meet/moqqy must stay a copy of moqqy (change it there, then sync)`);
  }
  if (upstream) {
    for (const [name, hash] of Object.entries(manifest.files)) {
      const url = `https://raw.githubusercontent.com/${manifest.repository}/${manifest.commit}/${manifest.path}/${name}`;
      const r = await fetch(url);
      if (!r.ok) {
        problems.push(`${url}: HTTP ${r.status}`);
        continue;
      }
      if (sha256(Buffer.from(await r.arrayBuffer())) !== hash) problems.push(`${name} differs from moqqy at ${manifest.commit.slice(0, 12)}`);
    }
  }
  if (problems.length) {
    for (const p of problems) console.error(`✗ ${p}`);
    process.exit(1);
  }
  console.log(`✓ public/meet/moqqy is moqqy ${manifest.commit.slice(0, 12)}${upstream ? ", checked against GitHub" : ""} (${files.length} files)`);
}

async function sync(checkout, path) {
  const repo = resolve(checkout);
  path ??= (await readManifest().catch(() => null))?.path ?? DEFAULT_PATH;
  const from = join(repo, path);
  const commit = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const dirty = execFileSync("git", ["-C", repo, "status", "--porcelain", "--", path], { encoding: "utf8" }).trim();
  if (dirty) throw new Error(`${path} has uncommitted changes in ${checkout}; commit them first so the copy names a real commit.`);
  const names = await walk(from);
  if (!names.includes("meet/index.js")) throw new Error(`${from} has no meet/index.js: is this the right moqqy commit and --path?`);
  await mkdir(VENDOR, { recursive: true });
  for (const old of await vendoredFiles()) if (!names.includes(old)) await rm(join(VENDOR, old));
  const files = {};
  for (const name of names) {
    await mkdir(dirname(join(VENDOR, name)), { recursive: true });
    await copyFile(join(from, name), join(VENDOR, name));
    files[name] = sha256(await readFile(join(VENDOR, name)));
  }
  await writeFile(MANIFEST, `${JSON.stringify({ repository: REPOSITORY, commit, path, files }, null, 2)}\n`);
  console.log(`Copied ${names.length} files from moqqy ${commit.slice(0, 12)} (${path}). Run the tests, then commit public/meet/moqqy.`);
}

const args = process.argv.slice(2);
if (args[0] === "--check") await check();
else if (args[0] === "--upstream") await check({ upstream: true });
else if (args[0] && !args[0].startsWith("-")) {
  const at = args.indexOf("--path");
  await sync(args[0], at > 0 ? args[at + 1] : undefined);
} else {
  console.error("usage: node scripts/sync-moqqy.mjs <moqqy checkout> [--path <dir>] | --check | --upstream");
  process.exit(2);
}
