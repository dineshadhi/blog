// Before joining: can this network reach the media relay at all?
//
// Calls send pictures and sound over WebTransport, which runs on QUIC
// (UDP port 443). Some Wi-Fi, office and VPN networks block it, and then
// the call's room works (it is a WebSocket) but nobody sees or hears you.
// This opens a WebTransport session to the relay's address, without a
// token. A relay that answers at all, even to refuse, proves QUIC gets
// through; no answer at all is what a blocked network looks like.
//
// Copyright the moqqy authors. Licensed under MIT OR Apache-2.0.

/**
 * Whether this browser's answer to the check can be trusted. Chrome and the
 * other Chromium browsers turn the token-less session down at once, so a
 * slow or missing answer there really means a blocked network. Safari can
 * take longer than the cutoff on a network where calls work fine, so
 * elsewhere the check is skipped and the call's own banner says so if the
 * relay can't be reached once you're in.
 */
export function checkIsReliable(g = globalThis) {
  return !!g.navigator?.userAgentData;
}

/**
 * Resolves "reachable", "blocked" or "unknown" (no WebTransport here, or
 * no relay address to try).
 *
 * @param {string} origin  the relay's https origin, like https://relay.example.com
 * @param {object} [options]
 * @param {number} [options.timeoutMs]   no answer this long means blocked (default 7000)
 * @param {number} [options.answeredMs]  a refusal sooner than this is an answer (default 4000)
 */
export async function checkRelay(origin, { WebTransport = globalThis.WebTransport, timeoutMs = 7000, answeredMs = 4000, now = () => performance.now() } = {}) {
  if (typeof origin !== "string" || !origin.startsWith("https://") || typeof WebTransport !== "function") return "unknown";
  const started = now();
  let transport;
  try {
    transport = new WebTransport(origin);
  } catch {
    return "unknown";
  }
  transport.closed?.catch?.(() => {});
  let timer;
  const timeout = new Promise((resolve) => (timer = setTimeout(() => resolve("timeout"), timeoutMs)));
  const result = await Promise.race([
    Promise.resolve(transport.ready).then(() => "ready", () => "refused"),
    timeout,
  ]);
  clearTimeout(timer);
  try {
    transport.close();
  } catch {
    // Never opened.
  }
  if (result === "ready") return "reachable";
  // Refused quickly: the relay answered (it wants a token), so QUIC works.
  // Refused late is a handshake that gave up.
  if (result === "refused" && now() - started < answeredMs) return "reachable";
  return "blocked";
}
