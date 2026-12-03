// Tahoe Cedars permit packet email Worker
//
// Routes
//   GET  /api/addresses  list of project address names for the dropdown
//   POST /api/send  { address, email, website }
//     -> { sent: true, address, sewer }     packet emailed (sewer: map was attached)
//     -> { found: true, pulled: true }      permit already pulled; nothing sent
//                                           (send { ..., anyway: true } to email a copy)
//     -> { found: false }                   address not in the project list
//     -> { found: false, ambiguous: true }  more than one match
//     -> { error: "..." }                   bad email, too many requests, or flow failure
// Everything else is served from /public.
//
// The Worker matches the address, then hands the request to a Power Automate
// flow (FLOW_URL secret). The flow emails the packet and map from
// tahoecedars@tcpud.org, then updates the tracking sheet.

import parcels from "./parcels.json";
import { normalizeNumber, normalizeStreet, addrKey } from "./normalize.js";

// Address names only (no APNs or file names) for the dropdown picker.
// [address, 1] means a permit has already been pulled for that address.
const ADDRESS_LIST = JSON.stringify(
  parcels
    .map((p) => (p.pulled ? [p.address, 1] : [p.address, 0]))
    .sort((a, b) => addrKey(a[0]).localeCompare(addrKey(b[0]), "en", { numeric: true }))
);

const EMAIL_RE = /^[^\s@<>(),;:"\[\]]+@[^\s@<>(),;:"\[\]]+\.[A-Za-z]{2,}$/;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/send" && request.method === "POST") {
      return send(request, env);
    }
    if (url.pathname === "/api/addresses" && request.method === "GET") {
      return new Response(ADDRESS_LIST, {
        headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" },
      });
    }
    return env.ASSETS.fetch(request);
  },
};

function findParcel(streetNumber, streetName) {
  const number = normalizeNumber(streetNumber);
  const street = normalizeStreet(streetName);
  if (!number || !street.full) return { hits: [] };
  const sameNumber = parcels.filter((p) => p.number === number);
  // Exact street match first ("9th Ave"), then without suffix ("9th").
  let hits = sameNumber.filter((p) => p.street === street.full);
  if (!hits.length) hits = sameNumber.filter((p) => p.streetBase === street.base);
  return { hits };
}

async function send(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_request" }, 400);
  }

  // Hidden form field that people never fill in. Bots usually do.
  if (body.website) return json({ sent: true, address: "" });

  const email = String(body.email || "").trim();
  if (!EMAIL_RE.test(email) || email.length > 254) {
    return json({ error: "bad_email" }, 400);
  }

  // Limit repeat requests per visitor and per email address.
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await allowed(env, "ip:" + ip)) || !(await allowed(env, "email:" + email.toLowerCase()))) {
    return json({ error: "too_many" }, 429);
  }

  // The page sends the address picked from the dropdown. Older requests
  // with separate street number and name still work.
  const { hits } = body.address
    ? { hits: parcels.filter((p) => addrKey(p.address) === addrKey(body.address)) }
    : findParcel(body.streetNumber, body.streetName);
  if (hits.length > 1) return json({ found: false, ambiguous: true });
  if (hits.length === 0) return json({ found: false });
  const parcel = hits[0];
  // Permit already pulled: show the message unless the owner chose
  // "Email My Packet Anyway". Those copies aren't tracked in the sheet.
  if (parcel.pulled && !body.anyway) {
    return json({ found: true, pulled: true, address: parcel.address });
  }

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
    permitPulled: !!parcel.pulled,
    requestedAt: new Date().toISOString(),
  };

  if (!env.FLOW_URL) {
    console.error("FLOW_URL secret is not set");
    return json({ error: "unavailable" }, 503);
  }

  let res;
  try {
    res = await fetch(env.FLOW_URL.trim().replace(/^["']|["']$/g, ""), {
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

  // The flow reports whether a sewer map was found and attached.
  const result = await res.json().catch(() => ({}));
  const sewer = result.sewer === true || result.sewer === "true";
  return json({ sent: true, address: parcel.address, sewer });
}

// Uses the Workers rate limiting binding if configured (wrangler.jsonc).
async function allowed(env, key) {
  if (!env.RATE_LIMITER) return true;
  try {
    const { success } = await env.RATE_LIMITER.limit({ key });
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
// "Ph1_Permit_7TH AVE 7024.pdf" -> "Ph1_7TH AVE 7024.pdf"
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
