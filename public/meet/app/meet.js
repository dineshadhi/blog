// Meet at meet.dineshadhi.com: video calls over Media over QUIC.
//
// Built on moqqy's meet library (/meet/moqqy/meet, a copy of moqqy's
// web/src/meet), like moqqy-meet (github.com/dineshadhi/moqqy-meet), whose
// app this follows. The library does the call itself:
//
//   - `Room` joins a call over one WebSocket to the meeting's Durable Object
//     (worker/meet.js), which says who is in the call, their camera,
//     microphone and raised hand, which tracks they publish, and the chat.
//   - Pictures and sound go over Media over QUIC through a relay, never
//     through the Worker. The Room publishes your tracks and subscribes to
//     everyone else's; `RemoteTrack.attach()` gives the canvas a person's
//     video is drawn into.
//
// This file is only the app around it: the views, the preview before
// joining, the tiles, the buttons, chat and people, in this site's look.
// Meetings live at /join/<code> on meet.dineshadhi.com.
//
// Copyright the moqqy authors. Licensed under MIT OR Apache-2.0.

import { Room, isMediaSupported, openCamera, openMicrophone, openRelaySession, openScreen, parseCode, CAMERA_CONSTRAINTS } from "/meet/moqqy/meet/index.js";
import { fitTiles } from "/meet/app/fit.js";

const $ = (id) => document.getElementById(id);

const TITLE = "Meet — Dinesh Adhithya";

const supported = {
  media: isMediaSupported(),
  devices: !!navigator.mediaDevices?.getUserMedia,
  screen: !!navigator.mediaDevices?.getDisplayMedia,
};

const store = {
  get(key) {
    try {
      return localStorage.getItem(`meet.${key}`);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`meet.${key}`, value);
    } catch {
      // Private mode: settings are not remembered.
    }
  },
};

function describe(e) {
  if (e?.name === "NotAllowedError") return "permission was refused";
  if (e?.name === "NotFoundError") return "no device was found";
  if (e?.name === "NotReadableError") return "the device is in use by another app";
  return e?.message ?? String(e);
}

function initials(name) {
  const words = String(name || "?").trim().split(/\s+/).filter(Boolean);
  const first = [...(words[0] ?? "?")][0] ?? "?";
  const last = words.length > 1 ? [...words[words.length - 1]][0] : "";
  return (first + last).toUpperCase();
}

/** A steady colour for a person, from their id. */
function hue(id) {
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function setIcon(button, name) {
  button.querySelector("use").setAttribute("href", `#i-${name}`);
}

function setStatus(node, text, error = false) {
  node.textContent = text;
  node.classList.toggle("error", error);
}

// ---------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------

const VIEWS = ["home", "setup", "call", "end"];
let view = "home";

function show(name) {
  view = name;
  // A relay session opened on the joining page that the call did not take.
  if (name !== "setup") dropPrejoin();
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== name;
  document.body.classList.toggle("in-call", name === "call");
  // The page animates in once; later views swap without a jump.
  requestAnimationFrame(() => $(`view-${name}`).classList.add("shown"));
}

function ending(title, text, { rejoin = false, disconnected = false } = {}) {
  $("end-title").textContent = title;
  $("end-text").textContent = text;
  $("end-rejoin").hidden = !rejoin;
  $("end-state").hidden = !disconnected;
  document.title = TITLE;
  show("end");
  $("end-title").focus();
}

// ---------------------------------------------------------------------
// The server's settings (GET /api/config)
// ---------------------------------------------------------------------

let config = { features: ["chat", "screen", "hand"], create: "closed", turnstileSiteKey: "", maxParticipants: 0, media: false };
const has = (feature) => config.features.includes(feature);

async function loadConfig() {
  try {
    const r = await fetch("/api/config");
    if (r.ok) config = { ...config, ...(await r.json()) };
  } catch {
    // Served without the Worker: only the pages work.
  }
  document.title = TITLE;
  $("ctl-chat").hidden = !has("chat");
  $("tab-chat").hidden = !has("chat");
  $("ctl-hand").hidden = !has("hand");
}

// ---------------------------------------------------------------------
// Starting a meeting, after a Turnstile check
// ---------------------------------------------------------------------

const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let turnstile = null; // { widget, pending }
let turnstileLoad = null;

/** The check stays out of sight unless Turnstile needs the person to do something. */
function loadTurnstile() {
  turnstileLoad ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.onload = () => {
      const settle = (fn, value) => {
        const p = turnstile?.pending;
        if (!p) return;
        turnstile.pending = null;
        p[fn](value);
      };
      const widget = window.turnstile.render("#setup-check", {
        sitekey: config.turnstileSiteKey,
        action: "create-meeting",
        execution: "execute",
        appearance: "interaction-only",
        callback: (token) => settle("resolve", token),
        "error-callback": () => settle("reject", new Error("The bot check failed. Reload the page and try again.")),
        "timeout-callback": () => settle("reject", new Error("The bot check timed out. Try again.")),
      });
      turnstile = { widget, pending: null };
      resolve();
    };
    script.onerror = () => {
      turnstileLoad = null;
      reject(new Error("The bot check could not load. Check your connection and try again."));
    };
    document.head.append(script);
  });
  return turnstileLoad;
}

async function botCheck() {
  await loadTurnstile();
  window.turnstile.reset(turnstile.widget);
  const token = new Promise((resolve, reject) => (turnstile.pending = { resolve, reject }));
  window.turnstile.execute(turnstile.widget);
  return token;
}

/** Makes a meeting (POST /api/meet) and returns its code. */
async function createMeeting() {
  let body = {};
  if (config.create === "turnstile") {
    setStatus($("setup-status"), "Checking you're not a bot…");
    body = { turnstile: await botCheck() };
  }
  const r = await fetch("/api/meet", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const answer = await r.json().catch(() => ({}));
  if (r.status === 403) throw new Error("The bot check did not pass. Try again.");
  if (!r.ok || !answer.room) throw new Error(answer.error || `The meeting could not be created (${r.status}).`);
  return answer.room;
}

// ---------------------------------------------------------------------
// Your camera and microphone. The app opens them for the preview and
// hands the same tracks to the Room, so joining asks for nothing again.
// ---------------------------------------------------------------------

const local = {
  cam: null, // MediaStreamTrack while the camera is on
  mic: null, // MediaStreamTrack once the microphone is open (muted by .enabled)
  screen: null, // MediaStreamTrack while sharing
  camOn: store.get("cam") !== "off",
  micOn: store.get("mic") !== "off",
  camId: store.get("camId") || "",
  micId: store.get("micId") || "",
  camError: "",
  micError: "",
};

const cameraResolutions = {
  360: { width: 640, height: 360, bitrate: 450_000 },
  480: { width: 854, height: 480, bitrate: 700_000 },
  720: { width: 1280, height: 720, bitrate: 1_500_000 },
  1080: { width: 1920, height: 1080, bitrate: 3_000_000 },
};
const DEFAULT_RESOLUTION = "480";
const savedResolution = store.get("resolution");
let resolution = savedResolution === "auto" || Object.hasOwn(cameraResolutions, savedResolution)
  ? savedResolution
  : DEFAULT_RESOLUTION;

function cameraConstraints() {
  const size = cameraResolutions[resolution];
  if (!size) return CAMERA_CONSTRAINTS;
  return { ...CAMERA_CONSTRAINTS, width: { ideal: size.width }, height: { ideal: size.height } };
}

/**
 * Opens what is switched on. Calls run one after another, and Join waits
 * for any still running, so a call is never joined while the camera or
 * microphone is still opening (or waiting on the browser's permission
 * prompt): those would then never be sent.
 */
let devicesQueue = Promise.resolve();
let devicesOpening = 0;
function openDevices() {
  devicesOpening++;
  const run = devicesQueue.then(openDevicesNow, openDevicesNow).finally(() => devicesOpening--);
  devicesQueue = run.catch(() => {});
  return run;
}

/** Waits for devices still opening, saying so on the setup page. */
async function devicesSettled() {
  if (!devicesOpening) return;
  setStatus($("setup-status"), "Waiting for your camera and microphone…");
  await devicesQueue;
  setStatus($("setup-status"), "");
}

async function openDevicesNow() {
  if (!supported.devices) {
    local.camError = local.micError = "This browser cannot use a camera or microphone here.";
    return;
  }
  const [cam, mic] = await Promise.allSettled([
    local.camOn && !local.cam ? openCamera({ deviceId: local.camId, constraints: cameraConstraints() }) : Promise.resolve(local.cam),
    !local.mic ? openMicrophone({ deviceId: local.micId }) : Promise.resolve(local.mic),
  ]);
  if (cam.status === "fulfilled") {
    if (cam.value && cam.value !== local.cam) cam.value.addEventListener("ended", cameraLost);
    local.cam = cam.value;
    if (local.cam) local.camError = "";
  } else {
    local.camError = `Camera: ${describe(cam.reason)}.`;
    local.camOn = false;
  }
  if (mic.status === "fulfilled") {
    if (mic.value && mic.value !== local.mic) mic.value.addEventListener("ended", microphoneLost);
    local.mic = mic.value;
    local.micError = "";
  } else {
    local.micError = `Microphone: ${describe(mic.reason)}.`;
    local.micOn = false;
  }
  if (local.mic) local.mic.enabled = local.micOn;
}

async function listDevices(cameraSelect, micSelect) {
  let devices = [];
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch {
    // No list: the selects stay on the default device.
  }
  const fill = (select, kind, current, fallback) => {
    const list = devices.filter((d) => d.kind === kind && d.deviceId);
    select.replaceChildren();
    if (!list.length) {
      const option = el("option", "", fallback);
      option.value = "";
      select.append(option);
      select.disabled = true;
      return;
    }
    select.disabled = false;
    list.forEach((d, i) => {
      const option = el("option", "", d.label || `${kind === "videoinput" ? "Camera" : "Microphone"} ${i + 1}`);
      option.value = d.deviceId;
      select.append(option);
    });
    select.value = current && list.some((d) => d.deviceId === current) ? current : list[0].deviceId;
  };
  const camNow = local.cam?.getSettings().deviceId || local.camId;
  const micNow = local.mic?.getSettings().deviceId || local.micId;
  fill(cameraSelect, "videoinput", camNow, local.camError ? "No camera available" : "Default camera");
  fill(micSelect, "audioinput", micNow, local.micError ? "No microphone available" : "Default microphone");
}

/** Switches to another camera; in a call, the Room sends the new one. */
async function switchCamera(deviceId) {
  local.camId = deviceId;
  store.set("camId", deviceId);
  if (!local.camOn) return;
  const old = local.cam;
  local.cam = await openCamera({ deviceId, constraints: cameraConstraints() });
  local.cam.addEventListener("ended", cameraLost);
  if (room) await room.localParticipant.setCameraEnabled(true, { track: local.cam }).catch(trackError);
  old?.stop();
  showLocalVideo();
}

/** Switches to another microphone; in a call, the Room sends the new one. */
async function switchMicrophone(deviceId) {
  local.micId = deviceId;
  store.set("micId", deviceId);
  const old = local.mic;
  local.mic = await openMicrophone({ deviceId });
  local.mic.enabled = local.micOn;
  local.mic.addEventListener("ended", microphoneLost);
  if (room) {
    await room.localParticipant.setMicrophoneEnabled(true, { track: local.mic }).catch(trackError);
    if (!local.micOn) await room.localParticipant.setMicrophoneEnabled(false);
  }
  old?.stop();
  if (view === "setup") meter.attach(local.mic);
}

function cameraLost(e) {
  if (e.target !== local.cam) return;
  local.cam = null;
  local.camOn = false;
  toast("Your camera stopped.");
  showLocalVideo();
  if (view === "setup") syncSetup();
  else syncLocal();
}

function microphoneLost(e) {
  if (e.target !== local.mic) return;
  local.mic = null;
  local.micOn = false;
  toast("Your microphone stopped.");
  if (view === "setup") syncSetup();
  else syncLocal();
}

/** A small level meter for the microphone on the setup screen. */
const meter = {
  ctx: null,
  analyser: null,
  source: null,
  frame: 0,
  attach(track) {
    if (!track || typeof AudioContext === "undefined") return;
    this.ctx ??= new AudioContext();
    this.source?.disconnect();
    this.analyser ??= this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.source = this.ctx.createMediaStreamSource(new MediaStream([track]));
    this.source.connect(this.analyser);
    if (!this.frame) this.loop();
  },
  loop() {
    const data = new Uint8Array(this.analyser.fftSize);
    const tick = () => {
      if (!this.analyser) return;
      this.frame = requestAnimationFrame(tick);
      if (view !== "setup") return;
      this.analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const v of data) sum += ((v - 128) / 128) ** 2;
      const level = local.micOn && local.mic ? Math.min(1, Math.sqrt(sum / data.length) * 4) : 0;
      $("setup-level").style.transform = `scaleX(${level.toFixed(3)})`;
    };
    tick();
  },
  resume() {
    this.ctx?.resume().catch(() => {});
  },
  stop() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.source?.disconnect();
    this.ctx?.close().catch(() => {});
    this.ctx = this.analyser = this.source = null;
  },
};

// ---------------------------------------------------------------------
// Setup: preview, devices and name, before creating or joining
// ---------------------------------------------------------------------

let code = null; // the meeting's code
let creating = false;
let created = false;

function showLocalVideo() {
  const stream = local.cam ? new MediaStream([local.cam]) : null;
  for (const video of [$("setup-video"), selfTile?.querySelector("video")]) {
    if (!video) continue;
    if ((video.srcObject?.getVideoTracks()[0] ?? null) !== local.cam) video.srcObject = stream;
  }
}

function syncSetup() {
  const name = $("setup-name").value.trim() || "You";
  $("setup-preview").classList.toggle("has-video", !!local.cam && local.camOn);
  $("setup-avatar").querySelector("span").textContent = initials(name);
  $("setup-avatar").style.setProperty("--hue", hue(name));
  const mic = $("setup-mic");
  mic.setAttribute("aria-pressed", String(local.micOn));
  mic.setAttribute("aria-label", local.micOn ? "Turn off microphone" : "Turn on microphone");
  mic.classList.toggle("off", !local.micOn);
  setIcon(mic, local.micOn ? "mic" : "mic-off");
  const cam = $("setup-cam");
  cam.setAttribute("aria-pressed", String(local.camOn));
  cam.setAttribute("aria-label", local.camOn ? "Turn off camera" : "Turn on camera");
  cam.classList.toggle("off", !local.camOn);
  setIcon(cam, local.camOn ? "cam" : "cam-off");
  $("setup-camnote").textContent = local.camOn ? "" : local.camError || "Your camera is off";
  const notes = [];
  if (local.micError) notes.push(local.micError);
  if (!supported.media) notes.push("This browser cannot send or receive video over WebTransport, so you can join and chat but not see or hear the call. Try a recent Chrome or Edge.");
  else if (!config.media) notes.push("Video is not set up on this server yet, so the call has chat only.");
  $("setup-note").textContent = notes.join(" ");
}

function randomGuestName() {
  const adjectives = ["Bright", "Calm", "Curious", "Happy", "Kind", "Quick", "Sunny", "Swift"];
  const animals = ["Fox", "Hare", "Koala", "Otter", "Owl", "Panda", "Robin", "Wren"];
  const pick = (items) => items[Math.floor(Math.random() * items.length)];
  const number = 100 + Math.floor(Math.random() * 900);
  return `${pick(adjectives)} ${pick(animals)} ${number}`;
}

const guestName = randomGuestName();

// Before joining a meeting, open its real relay session: if it opens, the
// call's video will get through; if not, say so loudly, since the room would
// work and the picture and sound not. Joining hands the open session to the
// call. A new meeting has no relay URL until it exists, so there the call's
// own banner says so if the relay can't be reached.
let prejoin = null;
let relayCheck = 0;
function dropPrejoin() {
  prejoin?.close();
  prejoin = null;
}
async function checkNetwork() {
  const warning = $("setup-relay");
  const run = ++relayCheck;
  dropPrejoin();
  if (creating || !supported.media || !config.media) return (warning.hidden = true);
  const retry = $("setup-relay-retry");
  const done = (blocked) => {
    retry.disabled = false;
    retry.textContent = "Check again";
    warning.hidden = !blocked;
  };
  retry.disabled = true;
  retry.textContent = "Checking…";
  let relay = null;
  try {
    relay = (await (await fetch(`/api/meet/${code}`)).json()).relay ?? null;
  } catch {
    // Unknown: say nothing rather than guess.
  }
  if (run !== relayCheck || view !== "setup") return;
  if (!relay) return done(false);
  const session = (prejoin = openRelaySession(relay, { timeoutMs: 10000 }));
  const opened = await session.ready.then(() => true, () => false);
  if (session !== prejoin) return;
  done(!opened);
}
$("setup-relay-retry").onclick = () => checkNetwork();
window.addEventListener("online", () => {
  if (!$("view-setup").hidden) checkNetwork();
});

async function enterSetup() {
  show("setup");
  checkNetwork();
  $("setup-eyebrow").textContent = creating ? "New meeting" : `Meeting ${code}`;
  $("setup-title").textContent = creating ? "Get ready to start" : "Ready to join?";
  $("setup-go").textContent = creating ? "Create and join" : "Join now";
  $("setup-name").value = store.get("name") || guestName;
  $("setup-resolution").value = resolution;
  syncResolutionNote();
  if (creating && config.create === "turnstile") loadTurnstile().catch(() => {});
  syncSetup();
  if (!creating) refreshWho();
  await openDevices();
  showLocalVideo();
  meter.attach(local.mic);
  syncSetup();
  await listDevices($("setup-camera"), $("setup-micsel"));
  if (!$("setup-name").value) $("setup-name").focus();
}

async function refreshWho() {
  try {
    const info = await (await fetch(`/api/meet/${code}`)).json();
    if (!info.exists) return;
    const people = info.people ?? [];
    let text = "No one else is here yet.";
    if (people.length === 1) text = `${people[0]} is in this call.`;
    else if (people.length === 2) text = `${people[0]} and ${people[1]} are in this call.`;
    else if (people.length > 2) text = `${people[0]}, ${people[1]} and ${info.count - 2} more are in this call.`;
    $("setup-who").textContent = text;
  } catch {
    // Only a nicety.
  }
}

$("setup-mic").onclick = async () => {
  meter.resume();
  local.micOn = !local.micOn;
  store.set("mic", local.micOn ? "on" : "off");
  if (local.micOn && !local.mic) {
    await openDevices();
    meter.attach(local.mic);
    await listDevices($("setup-camera"), $("setup-micsel"));
  }
  if (local.mic) local.mic.enabled = local.micOn;
  syncSetup();
};

$("setup-cam").onclick = async () => {
  local.camOn = !local.camOn;
  store.set("cam", local.camOn ? "on" : "off");
  if (local.camOn) {
    local.camError = "";
    await openDevices();
    await listDevices($("setup-camera"), $("setup-micsel"));
  } else {
    local.cam?.stop();
    local.cam = null;
  }
  showLocalVideo();
  syncSetup();
};

$("setup-camera").onchange = async (e) => {
  try {
    if (!local.camOn) {
      local.camId = e.target.value;
      store.set("camId", local.camId);
      return;
    }
    await switchCamera(e.target.value);
  } catch (err) {
    local.camError = `Camera: ${describe(err)}.`;
  }
  syncSetup();
};

$("setup-micsel").onchange = async (e) => {
  try {
    await switchMicrophone(e.target.value);
  } catch (err) {
    local.micError = `Microphone: ${describe(err)}.`;
  }
  syncSetup();
};

$("setup-name").oninput = () => syncSetup();

/** 1080p sends the most data, which can make the call lag on slower connections. */
function syncResolutionNote() {
  $("setup-resolution-note").hidden = $("setup-resolution").value !== "1080";
}
$("setup-resolution").onchange = () => syncResolutionNote();
document.addEventListener("pointerdown", () => meter.resume(), { once: true });

$("setup-form").onsubmit = async (e) => {
  e.preventDefault();
  meter.resume();
  const name = $("setup-name").value.trim();
  if (!name) return $("setup-name").focus();
  const selected = $("setup-resolution").value;
  resolution = selected === "auto" || Object.hasOwn(cameraResolutions, selected) ? selected : DEFAULT_RESOLUTION;
  store.set("resolution", resolution);
  store.set("name", name);
  const go = $("setup-go");
  go.disabled = true;
  try {
    await devicesSettled();
    if (creating) {
      code = await createMeeting();
      creating = false;
      created = true;
      history.replaceState(null, "", callPath(code));
    }
    setStatus($("setup-status"), "");
    if (local.camOn && local.cam) {
      // A camera may only offer a lower resolution. Keep its current track
      // if the browser cannot renegotiate the capture settings.
      await local.cam.applyConstraints(cameraConstraints()).catch(() => {});
    }
    await joinCall(name);
  } catch (err) {
    setStatus($("setup-status"), describe(err), true);
    go.disabled = false;
  }
};

// ---------------------------------------------------------------------
// The call, on the meet library's Room
// ---------------------------------------------------------------------

/** @type {Room | null} */
let room = null;
const call = {
  leaving: false,
  startedAt: 0,
  peers: new Map(), // id -> { p, tile, screenTile }
  chatIds: new Set(),
  chat: [],
  unread: 0,
  pinned: null, // tile key
  panel: null, // "chat" | "people" | null
};
let clockTimer = 0;

async function joinCall(name) {
  const size = cameraResolutions[resolution];
  const camera = size && { maxWidth: size.width, maxHeight: size.height, bitrate: size.bitrate };
  room = new Room({ url: `/api/meet/${code}/ws`, name, camera, relaySession: prejoin });
  prejoin = null; // the Room has it now
  const joiningRoom = room;
  room.on("connectionStateChanged", (state) => {
    syncConnectionStatus();
    if (state === "connected") {
      // The Room installs the welcome history synchronously after this event.
      queueMicrotask(() => {
        if (room === joiningRoom && !call.leaving) mergeChatHistory(joiningRoom.messages);
      });
    }
  });
  room.on("mediaStateChanged", syncConnectionStatus);
  room.on("disconnected", (reason) => {
    if (call.leaving) return;
    const [title, text, rejoin] = {
      "not-found": ["This meeting has ended", "The meeting no longer exists. Meetings are removed 30 days after anyone last used them."],
      forbidden: ["You can't join this meeting", "The meeting's server turned you away."],
      removed: ["You were removed", "Someone took you out of the meeting."],
      full: ["This meeting is full", "Try again when someone leaves.", true],
      replaced: ["You joined again somewhere else", "This meeting is open on another connection now.", true],
      unreachable: ["Couldn't stay connected", "The connection to the meeting kept dropping. Check your network and rejoin.", true],
    }[reason] ?? ["The meeting ended", "", true];
    stopEverything();
    ending(title, text, { rejoin, disconnected: true });
  });
  room.on("participantJoined", (p) => syncPeer(p, true));
  room.on("participantUpdated", (p, changed) => {
    if (changed.includes("handRaised") && p.handRaised) toast(`${p.name} raised their hand`, "hand");
    syncPeer(p);
  });
  room.on("participantLeft", (p) => removePeer(p.id, true));
  for (const event of ["trackPublished", "trackStarted", "trackUnpublished"]) room.on(event, (_track, p) => syncPeer(p));
  room.on("localTrackPublished", () => syncLocal());
  room.on("localTrackUnpublished", () => syncLocal());
  room.localParticipant.on("updated", () => syncLocal());
  room.on("message", (m) => addChat(m, true));
  room.on("error", (e) => {
    if (e.reason === "track" || e.reason === "device") toast(e.message);
    else if (e.reason === "rate-limited") toast("Slow down a little: some of your messages were not sent.");
    else console.warn("meet:", e.message);
  });

  // Hand the preview's tracks to the Room before joining, so everyone
  // sees your camera and hears your microphone from the start.
  const me = room.localParticipant;
  if (local.mic) {
    await me.setMicrophoneEnabled(true, { track: local.mic }).catch(trackError);
    if (!local.micOn) await me.setMicrophoneEnabled(false);
  }
  if (local.camOn && local.cam) await me.setCameraEnabled(true, { track: local.cam }).catch(trackError);

  call.startedAt = Date.now();
  meter.stop();
  $("setup-video").srcObject = null;
  show("call");
  $("call-code").querySelector("span").textContent = code;
  document.title = `${code} · ${TITLE}`;
  ensureSelfTile();
  syncLocal();
  layout();
  syncConnectionStatus();
  clockTimer = setInterval(() => {
    $("call-clock").textContent = clock(Date.now() - call.startedAt);
    $("call-sound").hidden = !room?.audioBlocked;
    for (const peer of call.peers.values()) syncPeerMediaWait(peer);
  }, 1000);
  if (created) showReady();
  try {
    await room.join();
  } catch {
    return; // "disconnected" has shown why.
  }
  // This click joined the call, so sound may start.
  room.startAudio().catch(() => {});
  mergeChatHistory(room.messages);
  for (const p of room.participants.values()) syncPeer(p);
  scrollChat(true);
  syncLocal();
}

function syncConnectionStatus() {
  const signaling = room?.connectionState;
  const media = room?.mediaState;
  let status;
  if (signaling === "reconnecting") {
    status = ["recovering", "Reconnecting to the call", "Waiting for your network connection."];
  } else if (signaling !== "connected") {
    status = ["joining", "Joining the call", "Connecting to the meeting room."];
  } else if (media === "failed") {
    status = ["failed", "Others can't see or hear you",
      "Your network isn't letting the call's video through. It may block QUIC (UDP port 443). Try mobile data or another Wi-Fi, or turn off your VPN. Still trying…"];
  } else if (media === "reconnecting") {
    status = ["recovering", "Restoring audio and video", "You’re still in the call."];
  } else if (media === "connecting" || (media === "off" && room.relay && room.mediaSupported)) {
    status = ["joining", "Connecting audio and video", "You’re in the meeting room."];
  } else {
    status = ["connected", "Connected", ""];
  }
  const [state, title, detail] = status;
  const banner = $("call-banner");
  if (banner.dataset.state === state && $("connection-title").textContent === title) return;
  banner.dataset.state = state;
  banner.setAttribute("role", state === "failed" ? "alert" : "status");
  $("connection-title").textContent = title;
  $("connection-detail").textContent = detail;
}

function trackError(e) {
  toast(describe(e));
}

$("call-sound").onclick = async () => {
  await room?.startAudio();
  $("call-sound").hidden = !room?.audioBlocked;
};

// ---------------------------------------------------------------------
// Tiles and layout
// ---------------------------------------------------------------------

let selfTile = null;
let selfScreenTile = null;

/** Element full screen works in desktop browsers and Android; not on iPhone. */
const canFullscreen = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);

/** A tile; `media` is a <video> for your own, or a person's canvas from the Room. */
function makeTile(key, media, { screen = false } = {}) {
  const tile = el("div", `tile${screen ? " screen" : ""}`);
  tile.dataset.key = key;
  const avatar = el("div", "avatar");
  avatar.append(el("span"));
  const label = el("div", "tile-label");
  const mic = icon("mic-off");
  mic.classList.add("muted-icon");
  label.append(mic, el("span", "tile-name"));
  const hand = el("div", "tile-hand");
  hand.append(icon("hand"));
  const waiting = el("div", "tile-waiting");
  waiting.setAttribute("role", "status");
  waiting.hidden = true;
  const spinner = el("span", "tile-spinner");
  spinner.setAttribute("aria-hidden", "true");
  waiting.append(spinner, el("span", "tile-waiting-text"));
  tile.append(media, avatar, label, hand, waiting);
  // Camera tiles can move between their normal position and the stage.
  if (key !== "screen-self") {
    const actions = el("div", "tile-actions");
    const pin = el("button", "tile-pin");
    pin.type = "button";
    pin.append(icon("pin"));
    pin.onclick = (e) => {
      e.stopPropagation();
      togglePin(key);
    };
    actions.append(pin);
    if (canFullscreen) {
      const full = el("button", "tile-full");
      full.type = "button";
      full.append(icon("full"));
      full.onclick = (e) => {
        e.stopPropagation();
        toggleFullscreen(tile);
      };
      actions.append(full);
    }
    tile.append(actions);
    tile.ondblclick = () => togglePin(key);
  }
  return tile;
}

function ownVideo() {
  const video = el("video");
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  return video;
}

function fullscreenElement() {
  return document.fullscreenElement ?? document.webkitFullscreenElement ?? null;
}

async function toggleFullscreen(tile) {
  try {
    if (fullscreenElement() === tile) await (document.exitFullscreen ?? document.webkitExitFullscreen).call(document);
    else await (tile.requestFullscreen ?? tile.webkitRequestFullscreen).call(tile);
  } catch (e) {
    toast(`Could not go full screen: ${describe(e)}`);
  }
}

function syncFullscreenButtons() {
  const full = fullscreenElement();
  for (const b of document.querySelectorAll(".tile-full")) {
    const tile = b.closest(".tile");
    const on = full === tile;
    const name = tile.querySelector(".tile-name").textContent;
    b.classList.toggle("on", on);
    b.setAttribute("aria-label", on ? "Exit full screen" : `Full screen ${name}`);
    b.title = on ? "Exit full screen" : "Full screen";
  }
}
document.addEventListener("fullscreenchange", syncFullscreenButtons);
document.addEventListener("webkitfullscreenchange", syncFullscreenButtons);

function setTile(tile, { name, label, id, mic, hand, hasVideo }) {
  tile.querySelector(".avatar span").textContent = initials(name);
  tile.style.setProperty("--hue", hue(id));
  tile.querySelector(".tile-name").textContent = label;
  tile.querySelector(".muted-icon").style.display = mic ? "none" : "";
  tile.classList.toggle("hand", !!hand);
  tile.classList.toggle("has-video", !!hasVideo);
  syncPinButton(tile);
  if (tile.querySelector(".tile-full")) syncFullscreenButtons();
}

function syncPinButton(tile) {
  const pin = tile.querySelector(".tile-pin");
  if (!pin) return;
  const pinned = call.pinned === tile.dataset.key;
  const label = tile.querySelector(".tile-name").textContent;
  pin.setAttribute("aria-label", pinned ? `Restore ${label}` : `Maximise ${label}`);
  pin.title = pinned ? "Restore" : "Maximise";
  pin.classList.toggle("on", pinned);
}

function ensureSelfTile() {
  if (selfTile) return;
  selfTile = makeTile("self", ownVideo());
  selfTile.classList.add("self");
  $("self-view").append(selfTile);
  showLocalVideo();
}

function togglePin(key) {
  call.pinned = call.pinned === key ? null : key;
  for (const t of document.querySelectorAll(".tile")) syncPinButton(t);
  layout();
}

/** Everyone else's tiles, in order: shared screens, then people by when they joined. */
function allTiles() {
  const screens = [];
  const people = [];
  for (const peer of [...call.peers.values()].sort((a, b) => (a.p.joinedAt ?? 0) - (b.p.joinedAt ?? 0))) {
    if (peer.screenTile) screens.push(peer.screenTile);
    people.push(peer.tile);
  }
  return { screens, people };
}

/**
 * Your own camera, and your shared screen, sit small in the bottom right
 * corner. The main view holds everyone else: a grid sized so their tiles are
 * as large as the space allows, or, when a screen is shared or a tile is
 * maximised, that one on the stage and the rest in a strip beside it.
 */
function layout() {
  if (view !== "call") return;
  const corner = $("self-view");
  const { screens, people } = allTiles();
  const tiles = [...screens, ...people];
  const pinnedSelf = call.pinned === "self" ? selfTile : null;
  let spotTile = pinnedSelf ?? tiles.find((t) => t.dataset.key === call.pinned) ?? null;
  if (!spotTile && call.pinned) call.pinned = null;
  spotTile ??= screens[0] ?? null;
  if (!pinnedSelf && spotTile && tiles.length === 1 && !spotTile.classList.contains("screen")) spotTile = null;
  const own = [selfScreenTile, selfTile].filter((t) => t && t !== spotTile);
  // Restore the local tile before replacing the stage contents.
  own.forEach((t, i) => {
    if (corner.children[i] !== t) corner.insertBefore(t, corner.children[i] ?? null);
  });
  corner.hidden = !own.length;
  corner.classList.toggle("sharing", !!selfScreenTile);
  $("stage-empty").hidden = tiles.length > 0 || !!spotTile;
  const stage = $("stage");
  const spot = $("spot");
  const grid = $("grid");
  stage.classList.toggle("presenting", !!spotTile);
  spot.hidden = !spotTile;
  if (spotTile && spotTile.parentElement !== spot) spot.replaceChildren(spotTile);
  if (!spotTile) spot.replaceChildren();
  const rest = tiles.filter((t) => t !== spotTile);
  // Re-append only what moved, so playing videos are not interrupted.
  rest.forEach((t, i) => {
    if (grid.children[i] !== t) grid.insertBefore(t, grid.children[i] ?? null);
  });
  while (grid.children.length > rest.length) grid.lastElementChild.remove();
  grid.dataset.count = String(rest.length);
  if (selfTile) syncPinButton(selfTile);
  for (const t of tiles) syncPinButton(t);
  sizeGrid();
}

function sizeGrid() {
  const grid = $("grid");
  const stage = $("stage");
  const n = grid.children.length;
  if (!n) return;
  if (stage.classList.contains("presenting")) {
    grid.style.removeProperty("--tile-w");
    grid.style.removeProperty("--tile-h");
    return;
  }
  const fit = fitTiles(n, grid.clientWidth, grid.clientHeight, parseFloat(getComputedStyle(grid).columnGap) || 10);
  if (!fit) return;
  grid.style.setProperty("--tile-w", `${fit.w}px`);
  grid.style.setProperty("--tile-h", `${fit.h}px`);
}

new ResizeObserver(() => sizeGrid()).observe($("grid"));

// Room for the corner view at the end of the strip beside a maximised tile.
new ResizeObserver(() => {
  const corner = $("self-view");
  $("stage").style.setProperty("--corner-w", `${corner.offsetWidth}px`);
  $("stage").style.setProperty("--corner-h", `${corner.offsetHeight}px`);
}).observe($("self-view"));

$("self-view-toggle").onclick = () => {
  const small = $("self-view").classList.toggle("tucked");
  $("self-view-toggle").setAttribute("aria-label", small ? "Show your video" : "Hide your video");
  $("self-view-toggle").setAttribute("aria-expanded", String(!small));
};
$("empty-copy").onclick = async () => {
  await copyLink();
  $("empty-copy").lastChild.textContent = "Copied";
  setTimeout(() => ($("empty-copy").lastChild.textContent = "Copy invite link"), 1500);
};

// ---------------------------------------------------------------------
// Other people: one tile each, drawn into by the Room
// ---------------------------------------------------------------------

/** Creates or refreshes a person's tiles from the Room's RemoteParticipant. */
function syncPeer(p, isNew = false) {
  if (!room || p.isLocal || !p.id) return;
  let peer = call.peers.get(p.id);
  if (!peer) {
    peer = { p, tile: makeTile(p.id, p.videoTrack.attach()), screenTile: null };
    call.peers.set(p.id, peer);
    const tile = peer.tile;
    tile.classList.add("entering");
    setTimeout(() => tile.classList.remove("entering"), 400);
    if (isNew) $("people-count").classList.add("bump");
  }
  peer.p = p;
  // A screen tile shows while they share, even before its first picture.
  const sharing = !!p.media?.screen;
  if (sharing && !peer.screenTile) {
    peer.screenTile = makeTile(`screen-${p.id}`, p.screenTrack.attach(), { screen: true });
    const tile = peer.screenTile;
    tile.classList.add("entering");
    setTimeout(() => tile.classList.remove("entering"), 400);
    toast(`${p.name} is sharing their screen`);
  } else if (!sharing && peer.screenTile) {
    if (call.pinned === peer.screenTile.dataset.key) call.pinned = null;
    peer.screenTile.remove();
    peer.screenTile = null;
  }
  renderPeer(peer);
  renderPeople();
  layout();
}

// A live track can still display its last frame after packets stop arriving.
const tileProgress = new WeakMap();
function showMediaWait(tile, track, expected, label) {
  let message = "";
  if (expected) {
    const count = track.stats?.received;
    const now = performance.now();
    let sample = tileProgress.get(tile);
    if (!sample || sample.track !== track || sample.player !== track.player || sample.count !== count) {
      sample = { track, player: track.player, count, at: now };
      tileProgress.set(tile, sample);
    }
    if (room.mediaState !== "connected" || track.state !== "live" ||
        (label !== "screen share" && Number.isFinite(count) && (count === 0 || now - sample.at >= 5000))) {
      message = `Waiting for ${label}…`;
    }
  } else {
    tileProgress.delete(tile);
  }
  setWaiting(tile, message);
}

function setWaiting(tile, message) {
  const waiting = tile.querySelector(".tile-waiting");
  if (waiting.hidden === !message && waiting.lastElementChild.textContent === message) return;
  waiting.lastElementChild.textContent = message;
  waiting.hidden = !message;
}

/**
 * Why nobody can see or hear someone right now, as [kind, text], or null.
 * Their room connection dropped (away), or they are in the room but their
 * own connection to the relay is not up. An older client reports nothing.
 */
function peerProblem(p) {
  if (p.isAway) return ["away", "Reconnecting…"];
  if (!room?.relay) return null;
  switch (p.mediaState) {
    case "failed":
      return ["failed", "Can't connect audio and video"];
    case "unsupported":
      return ["failed", "Their browser can't send audio or video"];
    case "off":
    case "connecting":
      return ["connecting", "Connecting audio and video…"];
    case "reconnecting":
      return ["connecting", "Reconnecting audio and video…"];
    default:
      return null;
  }
}

function syncPeerMediaWait({ p, tile, screenTile }) {
  const problem = peerProblem(p);
  for (const t of [tile, screenTile]) {
    if (!t) continue;
    if (problem) t.dataset.peer = problem[0];
    else delete t.dataset.peer;
  }
  if (problem) {
    tileProgress.delete(tile);
    setWaiting(tile, problem[1]);
    if (screenTile) setWaiting(screenTile, problem[1]);
    return;
  }
  const canReceive = !!(room?.mediaSupported && room.relay);
  const camera = p.isCameraEnabled;
  showMediaWait(tile, camera ? p.videoTrack : p.audioTrack,
    canReceive && (camera || p.isMicrophoneEnabled), camera ? "video" : "audio");
  if (screenTile) showMediaWait(screenTile, p.screenTrack, canReceive, "screen share");
}

function renderPeer({ p, tile, screenTile }) {
  setTile(tile, {
    name: p.name,
    label: p.name,
    id: p.id,
    mic: p.isMicrophoneEnabled,
    hand: p.handRaised,
    hasVideo: p.isCameraEnabled && p.videoTrack.state === "live",
  });
  if (screenTile) {
    setTile(screenTile, { name: p.name, label: `${p.name}'s screen`, id: p.id, mic: true, hand: false, hasVideo: p.screenTrack.state === "live" });
  }
  syncPeerMediaWait({ p, tile, screenTile });
}

function removePeer(id, animate) {
  const peer = call.peers.get(id);
  if (!peer) return;
  call.peers.delete(id);
  if (call.pinned === id || call.pinned === `screen-${id}`) call.pinned = null;
  const remove = () => {
    peer.tile.remove();
    peer.screenTile?.remove();
    layout();
  };
  if (animate) {
    peer.tile.classList.add("leaving");
    setTimeout(remove, 220);
  } else remove();
  renderPeople();
}

// ---------------------------------------------------------------------
// Your own controls
// ---------------------------------------------------------------------

function syncLocal() {
  const me = room?.localParticipant;
  const micOn = local.micOn && !!local.mic;
  const camOn = local.camOn && !!local.cam;
  const mic = $("ctl-mic");
  mic.setAttribute("aria-pressed", String(micOn));
  mic.classList.toggle("off", !micOn);
  setIcon(mic, micOn ? "mic" : "mic-off");
  mic.querySelector("span").textContent = micOn ? "Mute" : "Unmute";
  const cam = $("ctl-cam");
  cam.setAttribute("aria-pressed", String(camOn));
  cam.classList.toggle("off", !camOn);
  setIcon(cam, camOn ? "cam" : "cam-off");
  cam.querySelector("span").textContent = camOn ? "Stop video" : "Start video";
  const screen = $("ctl-screen");
  screen.hidden = !has("screen") || !supported.screen || !supported.media || !room?.relay;
  screen.setAttribute("aria-pressed", String(!!local.screen));
  screen.classList.toggle("active", !!local.screen);
  screen.querySelector("span").textContent = local.screen ? "Stop sharing" : "Share";
  const hand = $("ctl-hand");
  hand.setAttribute("aria-pressed", String(!!me?.handRaised));
  hand.classList.toggle("active", !!me?.handRaised);
  hand.querySelector("span").textContent = me?.handRaised ? "Lower" : "Raise";
  const name = me?.name || $("setup-name").value.trim() || "You";
  const id = me?.id ?? "self";
  if (selfTile) setTile(selfTile, { name, label: "You", id, mic: micOn, hand: me?.handRaised, hasVideo: camOn });
  if (selfScreenTile) setTile(selfScreenTile, { name, label: "Your screen", id, mic: true, hand: false, hasVideo: true });
  renderPeople();
}

async function toggleMic() {
  const me = room.localParticipant;
  if (!local.mic) {
    local.micOn = true;
    await openDevices();
    if (!local.mic) {
      toast(local.micError || "The microphone could not be opened.");
      return syncLocal();
    }
    await me.setMicrophoneEnabled(true, { track: local.mic }).catch(trackError);
  } else {
    local.micOn = !local.micOn;
    await me.setMicrophoneEnabled(local.micOn);
  }
  store.set("mic", local.micOn ? "on" : "off");
  syncLocal();
}

async function toggleCam() {
  const button = $("ctl-cam");
  const me = room.localParticipant;
  button.disabled = true;
  try {
    if (local.camOn && local.cam) {
      // Ending the track turns the camera light off; turning it back on
      // publishes a new run of "video".
      local.camOn = false;
      const cam = local.cam;
      local.cam = null;
      await me.setCameraEnabled(false);
      cam.stop();
      showLocalVideo();
    } else {
      local.camOn = true;
      local.camError = "";
      await openDevices();
      if (!local.cam) {
        toast(local.camError || "The camera could not be opened.");
        local.camOn = false;
        return syncLocal();
      }
      showLocalVideo();
      await me.setCameraEnabled(true, { track: local.cam }).catch(trackError);
    }
    store.set("cam", local.camOn ? "on" : "off");
    syncLocal();
  } finally {
    button.disabled = false;
  }
}

async function toggleScreen() {
  if (local.screen) return stopScreen();
  let track;
  try {
    track = await openScreen();
  } catch (e) {
    if (e?.name !== "NotAllowedError") toast(`Could not share your screen: ${describe(e)}`);
    return;
  }
  local.screen = track;
  track.addEventListener("ended", () => stopScreen());
  const video = ownVideo();
  video.srcObject = new MediaStream([track]);
  selfScreenTile = makeTile("screen-self", video, { screen: true });
  selfScreenTile.classList.add("self-screen");
  syncLocal();
  layout();
  await room.localParticipant.setScreenShareEnabled(true, { track }).catch(trackError);
}

async function stopScreen() {
  if (!local.screen) return;
  const track = local.screen;
  local.screen = null;
  await room?.localParticipant.setScreenShareEnabled(false);
  track.stop();
  if (call.pinned === "screen-self") call.pinned = null;
  selfScreenTile?.remove();
  selfScreenTile = null;
  syncLocal();
  layout();
}

function toggleHand() {
  room.localParticipant.setHandRaised(!room.localParticipant.handRaised);
  syncLocal();
}

$("ctl-mic").onclick = () => toggleMic();
$("ctl-cam").onclick = () => toggleCam();
$("ctl-screen").onclick = () => toggleScreen();
$("ctl-hand").onclick = () => toggleHand();
$("ctl-leave").onclick = () => leave();
$("ctl-settings").onclick = async () => {
  await listDevices($("dev-camera"), $("dev-mic"));
  $("devices").showModal();
};
$("dev-camera").onchange = async (e) => {
  try {
    if (local.camOn) await switchCamera(e.target.value);
    else {
      local.camId = e.target.value;
      store.set("camId", local.camId);
    }
  } catch (err) {
    toast(`Could not switch camera: ${describe(err)}`);
  }
  syncLocal();
};
$("dev-mic").onchange = async (e) => {
  try {
    await switchMicrophone(e.target.value);
  } catch (err) {
    toast(`Could not switch microphone: ${describe(err)}`);
  }
  syncLocal();
};

document.addEventListener("keydown", (e) => {
  if (view !== "call" || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  const key = e.key.toLowerCase();
  if (key === "d") {
    e.preventDefault();
    toggleMic();
  } else if (key === "e") {
    e.preventDefault();
    toggleCam();
  }
});

/** A call's address. Older /<code> and moqqy-meet's /r/<code> links redirect here. */
const callPath = (c) => `/join/${c}`;
const meetingLink = () => `${location.origin}${callPath(code)}`;

async function copyLink() {
  try {
    await navigator.clipboard.writeText(meetingLink());
    toast("Meeting link copied");
  } catch {
    toast(meetingLink());
  }
}

$("call-code").onclick = copyLink;
$("people-copy").onclick = copyLink;

function showReady() {
  const card = $("ready");
  $("ready-link").textContent = `${location.host}${callPath(code)}`;
  card.hidden = false;
  $("ready-copy").onclick = async () => {
    await copyLink();
    $("ready-copy").textContent = "Copied";
    setTimeout(() => ($("ready-copy").textContent = "Copy"), 1500);
  };
  $("ready-close").onclick = () => (card.hidden = true);
}

function stopEverything() {
  clearInterval(clockTimer);
  for (const t of [local.cam, local.mic, local.screen]) t?.stop();
  local.cam = local.mic = local.screen = null;
  $("ready").hidden = true;
}

function leave() {
  call.leaving = true;
  room?.leave();
  stopEverything();
  ending("You left the meeting", `Meeting ${code}. Rejoin, or share the link so others can still use it.`, { rejoin: true });
}

$("end-rejoin").onclick = () => location.reload();
addEventListener("pagehide", () => {
  if (room && !call.leaving) room.leave();
});

// ---------------------------------------------------------------------
// Chat and people
// ---------------------------------------------------------------------

function openPanel(which) {
  if (which === "chat" && !has("chat")) which = "people";
  if (call.panel === which) which = null;
  call.panel = which;
  $("panel").hidden = !which;
  document.body.classList.toggle("panel-open", !!which);
  $("ctl-chat").setAttribute("aria-pressed", String(which === "chat"));
  $("ctl-people").setAttribute("aria-pressed", String(which === "people"));
  if (!which) return requestAnimationFrame(sizeGrid);
  for (const t of ["chat", "people"]) {
    $(`tab-${t}`).setAttribute("aria-selected", String(t === which));
    $(`tab-${t}`).tabIndex = t === which ? 0 : -1;
    $(`panel-${t}`).hidden = t !== which;
  }
  if (which === "chat") {
    call.unread = 0;
    renderUnread();
    scrollChat(true);
    if (matchMedia("(pointer: fine)").matches) $("chat-input").focus();
  }
  requestAnimationFrame(sizeGrid);
}

$("ctl-chat").onclick = () => openPanel("chat");
$("ctl-people").onclick = () => openPanel("people");
$("tab-chat").onclick = () => openPanel("chat");
$("tab-people").onclick = () => openPanel("people");
$("panel-close").onclick = () => openPanel(null);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || $("devices").open || fullscreenElement()) return;
  if (call.panel) openPanel(null);
  else if (view === "call" && call.pinned) togglePin(call.pinned);
});

function renderUnread() {
  const badge = $("chat-badge");
  badge.hidden = call.unread === 0;
  badge.textContent = call.unread > 9 ? "9+" : String(call.unread);
}

/** Text with web links made clickable. */
function linkify(text) {
  const out = document.createDocumentFragment();
  const re = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    out.append(text.slice(last, m.index));
    const a = el("a", "", m[0]);
    a.href = m[0];
    a.target = "_blank";
    a.rel = "noopener noreferrer nofollow";
    out.append(a);
    last = m.index + m[0].length;
  }
  out.append(text.slice(last));
  return out;
}

function chatTime(at) {
  const time = el("time", "", new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
  time.dateTime = new Date(at).toISOString();
  return time;
}

function chatItem(m, previous) {
  const you = m.from === room?.localParticipant.id;
  if (m.kind === "join" || m.kind === "leave") {
    const li = el("li", `msg system ${m.kind}`);
    li.append(el("span", "", `${you ? "You" : m.name} ${m.kind === "join" ? "joined" : "left"}`), chatTime(m.at));
    return li;
  }
  const li = el("li", `msg${you ? " mine" : ""}`);
  const grouped = previous && previous.kind === "text" && previous.from === m.from && m.at - previous.at < 120_000;
  if (!grouped) {
    const head = el("div", "msg-head");
    head.append(el("b", "", you ? "You" : m.name), chatTime(m.at));
    li.append(head);
  } else li.classList.add("grouped");
  const body = el("p", "msg-text");
  body.append(linkify(m.text));
  li.append(body);
  return li;
}

function mergeChatHistory(history) {
  const missing = history.filter(message => !call.chatIds.has(message.id));
  if (!missing.length) return;

  // A live message may already be visible after a line missed offline.
  // Rebuild the groups in server order without replaying chat notifications.
  for (const message of missing) {
    call.chatIds.add(message.id);
    call.chat.push(message);
  }
  call.chat.sort((a, b) => a.id - b.id);
  const list = $("chat-list");
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const items = call.chat.map((message, index) => chatItem(message, call.chat[index - 1]));
  list.replaceChildren(...items);
  $("chat-empty").hidden = true;
  if (nearBottom) scrollChat(true);
}

function addChat(m, live) {
  // After a reconnect the room sends recent chat again; show each line once.
  if (call.chatIds.has(m.id)) return;
  call.chatIds.add(m.id);
  const list = $("chat-list");
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const mine = m.from === room?.localParticipant.id;
  list.append(chatItem(m, call.chat[call.chat.length - 1]));
  call.chat.push(m);
  $("chat-empty").hidden = call.chat.length > 0;
  if (nearBottom || mine) scrollChat();
  if (!live || mine) return;
  if (m.kind === "join" || m.kind === "leave") return toast(`${m.name} ${m.kind === "join" ? "joined" : "left"}`);
  if (has("chat") && call.panel !== "chat") {
    call.unread++;
    renderUnread();
    toast(`${m.name}: ${m.text.length > 90 ? `${m.text.slice(0, 90)}…` : m.text}`, "chat", () => openPanel("chat"));
  }
}

function scrollChat(instant = false) {
  const list = $("chat-list");
  list.scrollTo({ top: list.scrollHeight, behavior: instant ? "instant" : "smooth" });
}

const input = $("chat-input");
function growInput() {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
}
input.oninput = growInput;
input.onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("chat-form").requestSubmit();
  }
};
$("chat-form").onsubmit = (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  if (!room?.sendMessage(text)) return toast("Not connected. Your message was not sent.");
  input.value = "";
  growInput();
};

function renderPeople() {
  const list = $("people-list");
  const people = [];
  const me = room?.localParticipant;
  if (me) people.push({ id: me.id ?? "self", name: me.name, hand: me.handRaised, screen: !!local.screen, mic: local.micOn && !!local.mic, cam: local.camOn && !!local.cam, you: true });
  for (const { p } of call.peers.values()) {
    people.push({ id: p.id, name: p.name, hand: p.handRaised, screen: !!p.media?.screen, mic: p.isMicrophoneEnabled, cam: p.isCameraEnabled, problem: peerProblem(p) });
  }
  $("people-count").textContent = String(people.length || 1);
  list.replaceChildren(
    ...people.map((p) => {
      const li = el("li", "person");
      const avatar = el("div", "avatar sm");
      avatar.style.setProperty("--hue", hue(p.id));
      avatar.append(el("span", "", initials(p.name)));
      const name = el("span", "person-name", p.name);
      if (p.you) name.append(el("small", "", " (you)"));
      if (p.problem) name.append(el("span", `person-note ${p.problem[0]}`, p.problem[1]));
      const state = el("span", "person-state");
      if (p.hand) {
        const svg = icon("hand");
        svg.classList.add("hand");
        state.append(svg);
      }
      if (p.screen) state.append(icon("screen"));
      for (const [on, kind] of [
        [p.cam, "cam"],
        [p.mic, "mic"],
      ]) {
        const svg = icon(on ? kind : `${kind}-off`);
        if (!on) svg.classList.add("off");
        state.append(svg);
      }
      li.append(avatar, name, state);
      return li;
    }),
  );
}

// ---------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------

function toast(text, kind = "", onclick = null) {
  const box = $("toasts");
  const t = el(onclick ? "button" : "div", `toast${kind ? ` ${kind}` : ""}`);
  if (onclick) {
    t.type = "button";
    t.onclick = () => {
      onclick();
      t.remove();
    };
  }
  if (kind === "hand") t.append(icon("hand"));
  if (kind === "chat") t.append(icon("chat"));
  t.append(el("span", "", text));
  box.append(t);
  while (box.children.length > 4) box.firstElementChild.remove();
  setTimeout(() => t.classList.add("out"), 4200);
  setTimeout(() => t.remove(), 4600);
}

// ---------------------------------------------------------------------
// State, for the browser end-to-end test (e2e/meet.mjs)
// ---------------------------------------------------------------------

window.meetApp = {
  state() {
    const r = room;
    const me = r?.localParticipant;
    return {
      view,
      code,
      connected: r?.connectionState === "connected",
      mediaState: r?.mediaState ?? null,
      relay: !!r?.relay,
      namespace: r?.prefix ?? null,
      self: me
        ? {
            id: me.id,
            name: me.name,
            mic: me.isMicrophoneEnabled,
            cam: me.isCameraEnabled,
            hand: me.handRaised,
            media: me.media,
            sending: [...me.tracks.values()].filter((t) => t.published).map((t) => t.kind),
          }
        : null,
      peers: r
        ? [...r.participants.values()].map((p) => ({
            id: p.id,
            name: p.name,
            mic: p.isMicrophoneEnabled,
            cam: p.isCameraEnabled,
            hand: p.handRaised,
            video: p.videoTrack.state === "off" ? null : { state: p.videoTrack.state, frames: p.videoTrack.stats?.frames ?? 0 },
            audio: p.audioTrack.state === "off" ? null : { state: p.audioTrack.state, played: p.audioTrack.stats?.played ?? 0 },
          }))
        : [],
      chat: call.chat.map((m) => ({ kind: m.kind, name: m.name, text: m.text })),
      tiles: [...document.querySelectorAll("#view-call .tile:not(.leaving)")].map((t) => t.dataset.key),
      layout: {
        presenting: $("stage").classList.contains("presenting"),
        main: [...document.querySelectorAll("#spot .tile, #grid .tile")].map((t) => t.dataset.key),
        corner: [...document.querySelectorAll("#self-view .tile")].map((t) => t.dataset.key),
        empty: !$("stage-empty").hidden,
        tileWidth: $("grid").style.getPropertyValue("--tile-w"),
        tileHeight: $("grid").style.getPropertyValue("--tile-h"),
        stage: { w: $("grid").clientWidth, h: $("grid").clientHeight },
        window: { w: innerWidth, h: innerHeight },
      },
      banner: $("call-banner").dataset.state ?? null,
      config,
    };
  },
};

// ---------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------

$("home-new").onclick = () => {
  creating = true;
  code = null;
  enterSetup();
};

$("home-join").onsubmit = (e) => {
  e.preventDefault();
  const typed = parseCode($("home-code").value);
  if (!typed) {
    setStatus($("home-status"), "That doesn't look like a meeting code. Codes are nine letters, like kfr-tmb-wad.", true);
    return $("home-code").focus();
  }
  location.assign(callPath(typed));
};

$("home-code").oninput = () => setStatus($("home-status"), "");

async function init() {
  await loadConfig();
  const match = location.pathname.match(/^\/(?:join|r)\/([^/]+)\/?$/);
  if (!match) {
    show("home");
    if (config.create === "closed") {
      $("home-new").disabled = true;
      setStatus($("home-status"), "Starting meetings is turned off here. You can still join one with its code.");
    }
    return;
  }
  code = parseCode(match[1]);
  if (!code) return ending("Meeting not found", "That link does not name a meeting. Check the code, or start a new meeting.");
  if (location.pathname !== callPath(code)) history.replaceState(null, "", callPath(code));
  let info = null;
  try {
    info = await (await fetch(`/api/meet/${code}`)).json();
  } catch {
    // Handled below.
  }
  if (!info?.exists) {
    return ending(
      info ? "Meeting not found" : "Meetings are not available",
      info ? `There is no meeting ${code}. Check the code, or start a new meeting.` : "This server could not be reached. Check your connection and try again.",
    );
  }
  enterSetup();
}

init();
