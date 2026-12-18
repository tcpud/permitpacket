// Tahoe Cedars permit packet and permit status Worker
//
// Routes
//   GET  /api/addresses  [[address, phase], ...] for the dropdown (no APNs or file names)
//   POST /api/check  { address }
//     -> { mode: "form", address, token }          Phase 1, no application yet: show the email form
//     -> { mode: "status", address, status, dateReceived }   Phase 1, application on file
//     -> { mode: "notyet", address, phase }        Phase 2 and later: permits not available yet
//     -> { mode: "contact", address }              Phase 1 but no maps on file for it
//     -> { found: false }                          address not in the project
//     -> { error: "..." }                          too many requests or the status flow failed
//   POST /api/send  { address, email, token, website }
//     -> { sent: true, address, sewer }            packet emailed (sewer: sewer map attached)
//     -> { error: "recheck" }                      token missing or expired: run /api/check again
//     -> { error: "..." }                          bad email, too many requests, or flow failure
// Everything else is served from /public.
//
// Two Power Automate flows, both as Worker secrets:
//   STATUS_FLOW_URL  the existing permit status flow (reads the All Phases sheet)
//   FLOW_URL         the packet flow (emails the packet, then updates the tracking tab)

import parcels from "./parcels.json";
import { addrKey } from "./normalize.js";

const EMAIL_RE = /^[^\s@<>(),;:"\[\]]+@[^\s@<>(),;:"\[\]]+\.[A-Za-z]{2,}$/;
const TOKEN_MINUTES = 30;

const phaseOf = (p) => String(p.phase || "1");
const byKey = new Map();
for (const p of parcels) {
  const k = addrKey(p.address);
  byKey.set(k, byKey.has(k) ? null : p); // null marks a duplicate address
}

const ADDRESS_LIST = JSON.stringify(
  parcels
    .map((p) => [p.address, Number(phaseOf(p)) || 0])
    .sort((a, b) => addrKey(a[0]).localeCompare(addrKey(b[0]), "en", { numeric: true }))
);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/addresses" && request.method === "GET") {
      return new Response(ADDRESS_LIST, {
        headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" },
      });
    }
    if (url.pathname === "/api/check" && request.method === "POST") return check(request, env);
    if (url.pathname === "/api/send" && request.method === "POST") return send(request, env);
    return env.ASSETS.fetch(request);
  },
};

function lookup(address) {
  const k = addrKey(address);
  if (!byKey.has(k)) return { found: false };
  const parcel = byKey.get(k);
  return parcel ? { found: true, parcel } : { found: false, ambiguous: true };
}

// ---- Check: decide between the email form, status, or "not yet" ----
async function check(request, env) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: "bad_request" }, 400);

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await allowed(env, "check:" + ip, env.CHECK_LIMITER))) return json({ error: "too_many" }, 429);

  const { found, parcel, ambiguous } = lookup(body.address);
  if (!found) return json({ found: false, ambiguous: !!ambiguous });

  const phase = phaseOf(parcel);
  if (phase !== "1") return json({ mode: "notyet", address: parcel.address, phase });

  // Phase 1: ask the status flow whether an application is already on file.
  const status = await getStatus(env, parcel);
  if (status.error) return json({ error: "status_unavailable" }, 503);

  if (status.onFile) {
    return json({
      mode: "status",
      address: parcel.address,
      status: status.status,
      dateReceived: status.dateReceived || "",
    });
  }
  if (!parcel.mapFile || !parcel.imageryMapFile) {
    console.error(`No maps on file for ${parcel.address}`);
    return json({ mode: "contact", address: parcel.address });
  }
  return json({ mode: "form", address: parcel.address, token: await makeToken(env, parcel.address) });
}

async function getStatus(env, parcel) {
  if (!env.STATUS_FLOW_URL) {
    console.error("STATUS_FLOW_URL secret is not set");
    return { error: true };
  }
  const [streetNumber, ...rest] = parcel.address.trim().split(/\s+/);
  let res;
  try {
    res = await fetch(cleanUrl(env.STATUS_FLOW_URL), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ streetNumber, streetName: rest.join(" ") }),
    });
  } catch (err) {
    console.error(`Status flow call failed for ${parcel.address}: ${err}`);
    return { error: true };
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 500);
    console.error(`Status flow returned ${res.status} for ${parcel.address}: ${detail}`);
    return { error: true };
  }
  const data = await res.json().catch(() => ({}));
  const text = String(data.status || "").trim();
  // "No application on file yet" (or no record) means they can still get a packet.
  const onFile = data.found === true && text !== "" && !/no application/i.test(text);
  return { onFile, status: text, dateReceived: data.dateReceived };
}

// ---- Send: email the packet (only right after a "form" check) ----
async function send(request, env) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: "bad_request" }, 400);

  // Hidden form field that people never fill in. Bots usually do.
  if (body.website) return json({ sent: true, address: "" });

  const email = String(body.email || "").trim();
  if (!EMAIL_RE.test(email) || email.length > 254) return json({ error: "bad_email" }, 400);

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await allowed(env, "ip:" + ip)) || !(await allowed(env, "email:" + email.toLowerCase()))) {
    return json({ error: "too_many" }, 429);
  }

  const { found, parcel, ambiguous } = lookup(body.address);
  if (!found) return json({ found: false, ambiguous: !!ambiguous });

  // The token from /api/check proves this address was just cleared for a packet.
  if (!(await validToken(env, parcel.address, body.token))) return json({ error: "recheck" }, 409);

  if (!(await allowed(env, "parcel:" + (parcel.apn || parcel.address)))) {
    return json({ error: "too_many" }, 429);
  }

  const payload = {
    apn: parcel.apn || "",
    address: parcel.address,
    email,
    mapFileName: parcel.mapFile,
    mapAttachmentName: customerFilename(parcel.mapFile),
    imageryMapFileName: parcel.imageryMapFile,
    imageryMapAttachmentName: customerFilename(parcel.imageryMapFile),
    // Expected sewer map name, e.g. "7TH_7149_SSL.pdf". The flow attaches it
    // only if that file exists in the Maps folder (names aren't case sensitive).
    sewerMapFileName: sewerMapName(parcel.address),
    appVersion: env.APP_VERSION || "",
    // The flow skips the tracking sheet when this is true. Addresses without
    // an APN on file can't be matched to a row, so they skip it too.
    permitPulled: !parcel.apn,
    requestedAt: new Date().toISOString(),
  };

  if (!env.FLOW_URL) {
    console.error("FLOW_URL secret is not set");
    return json({ error: "unavailable" }, 503);
  }

  let res;
  try {
    res = await fetch(cleanUrl(env.FLOW_URL), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error(`Flow call failed for ${parcel.address}: ${err}`);
    return json({ error: "unavailable" }, 503);
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 500);
    console.error(`Flow returned ${res.status} for ${parcel.address}: ${detail}`);
    return json({ error: "unavailable" }, 503);
  }

  const result = await res.json().catch(() => ({}));
  const sewer = result.sewer === true || result.sewer === "true";
  return json({ sent: true, address: parcel.address, sewer });
}

// ---- Short-lived token tying a send to a recent check ----
// Signed with the packet flow URL, which is already a secret, so no extra setup.
async function sign(env, text) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(env.FLOW_URL || "dev-key"),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" }[c]));
}
async function makeToken(env, address) {
  const expires = Date.now() + TOKEN_MINUTES * 60 * 1000;
  return `${expires}.${await sign(env, `${addrKey(address)}|${expires}`)}`;
}
async function validToken(env, address, token) {
  const [expires, sig] = String(token || "").split(".");
  if (!expires || !sig || Number(expires) < Date.now()) return false;
  return sig === (await sign(env, `${addrKey(address)}|${expires}`));
}

// ---- Helpers ----
function cleanUrl(u) {
  return String(u).trim().replace(/^["']|["']$/g, "");
}

// Uses the Workers rate limiting binding if configured (wrangler.jsonc).
async function allowed(env, key, limiter = env.RATE_LIMITER) {
  if (!limiter) return true;
  try {
    const { success } = await limiter.limit({ key });
    return success;
  } catch {
    return true;
  }
}

// "7149 7TH AVENUE" -> "7TH_7149_SSL.pdf", "269 ELM STREET" -> "ELM_269_SSL.pdf"
export function sewerMapName(address) {
  const [number, street] = String(address).trim().split(/\s+/);
  return number && street ? `${street}_${number}_SSL.pdf` : "";
}

// Removes the word "Permit" from the stored file name so customers don't
// mistake the map for an issued permit.
export function customerFilename(stored) {
  const name = String(stored).split("/").pop();
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : ".pdf";
  const cleaned = stem
    .replace(/(^|[_\s-])permit(?=[_\s-]|$)/gi, "$1")
    .replace(/([_\s-])\1+/g, "$1")
    .replace(/^[_\s-]+|[_\s-]+$/g, "");
  return (cleaned || "Tahoe-Cedars-Map") + ext;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
