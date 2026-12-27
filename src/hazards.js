// Connecting the visual audit to the public record.
//
// Two halves, and only the first involves a model at all:
//
//   1. A structured audit pass asks Gemini which hazards from a fixed
//      vocabulary it can actually see in this corner's Street View frame. It
//      returns booleans, not prose.
//   2. Everything after that is arithmetic over DataSF. The labels CONFIRMED,
//      CANDIDATE and REPORTED are decided by the counts in `label()` below and
//      nowhere else, so the whole claim can be checked by reading one function.
//
// Why a separate audit call rather than reading the annotation pass: the image
// prompt names the two hazards it wants drawn, so it cannot discover anything.
// Corroborating a constant would prove nothing. This pass can come back with
// nothing flagged, which is the outcome that makes the flagged ones mean
// something.

import { soql } from "./resolve.js";

const DS_CRASHES = "ubvf-ztfx";
const DS_311 = "vw6y-z8j6";
const AUDIT_MODEL = "gemini-3.7-flash";
const RADIUS = 80;

// Bump when the vocabulary, the queries, or the thresholds change.
export const HAZARD_VERSION = "v1";

// Every crossing-pedestrian value in ped_action, listed exactly. DataSF carries
// case variants of the same label ("Crossing in" and "Crossing In"), so an
// exact IN list is safer here than a pattern match.
const CROSSING_ACTIONS = [
  "Crossing in Crosswalk at Intersection",
  "Crossing In Crosswalk at Intersection",
  "Crossing in Crosswalk Not at Intersection",
  "Crossing Not in Crosswalk",
];

// A 311 category needs this many reports in 12 months before it corroborates
// anything, or before it counts as something the record raised on its own.
const MIN_311 = 3;
// One pedestrian injury is not noise. It is the thing the page exists about.
const MIN_CRASH = 1;

// The controlled vocabulary. The model may only answer about these four, and
// each one carries the record query that can support or fail to support it.
export const HAZARDS = [
  {
    key: "faded_crosswalk",
    label: "Faded or sub-standard crosswalk markings",
    services: ["Street Defects", "Street Defect", "Sign Repair"],
    crossingCollisions: true,
  },
  {
    key: "turning_conflict",
    label: "Vehicle turning conflict zone",
    services: [],
    crossingCollisions: true,
  },
  {
    key: "lighting",
    label: "Inadequate street lighting",
    services: ["Streetlights"],
    crossingCollisions: false,
  },
  {
    key: "curb_sidewalk",
    label: "Curb or sidewalk in poor condition",
    services: ["Sidewalk or Curb", "Sidewalk and Curb", "Color Curb"],
    crossingCollisions: false,
  },
];

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(out);
}

// The words the audit asks, and the shape it may answer in. Exported so the
// offline batch (tools/promote_corners.mjs --full, under Vertex ADC) asks the
// same question in the same words with the same schema, and only the transport
// differs. Two copies of a prompt drift; one prompt with two callers cannot.
export const AUDIT_PROMPT = (c) =>
  `This is a real Street View photograph of ${c.name} in San Francisco. ` +
  "You are performing a pedestrian safety audit of what is visible in this specific photograph. " +
  "For each of the four conditions below, answer whether you can actually see evidence of it in " +
  "this image. Answer false when you cannot see it, when the view is obstructed, or when you are " +
  "unsure. Do not assume a condition is present because the intersection looks busy. " +
  "Conditions: faded_crosswalk (crosswalk markings that are worn, faded, missing, or not high " +
  "visibility), turning_conflict (a place where turning vehicles cross the pedestrian path), " +
  "lighting (visibly inadequate or absent street lighting), curb_sidewalk (damaged, broken, or " +
  "obstructed curb or sidewalk). Return only JSON.";

export const AUDIT_SCHEMA = {
  type: "OBJECT",
  properties: Object.fromEntries(
    HAZARDS.map((h) => [
      h.key,
      {
        type: "OBJECT",
        properties: {
          present: { type: "BOOLEAN" },
          note: { type: "STRING" },
        },
        required: ["present"],
      },
    ]),
  ),
  required: HAZARDS.map((h) => h.key),
};

// Both transports require a complete observation. Boolean("false") is true,
// and treating missing fields as false would invent a completed negative audit.
export function flagsFrom(parsed) {
  const flags = {};
  for (const { key } of HAZARDS) {
    const present = parsed?.[key]?.present;
    if (typeof present !== "boolean") throw new TypeError(`Expected a boolean for ${key}.present`);
    flags[key] = present;
  }
  return flags;
}

// The only model call in this file. It reports observations; it never labels.
export async function auditFrame(todayBytes, c, env) {
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${AUDIT_MODEL}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { inlineData: { mimeType: "image/jpeg", data: toBase64(todayBytes) } },
              { text: AUDIT_PROMPT(c) },
            ],
          },
        ],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: AUDIT_SCHEMA,
        },
      }),
    },
  );
  if (!r.ok) throw new Error(`gemini audit ${r.status}`);
  const d = await r.json();
  const text = (d?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
  return flagsFrom(JSON.parse(text));
}

// COUNT(*) must produce one nonnegative integer. DataSF also sends decimal
// digit strings. Reserve null for unavailable or malformed observations.
function count(value) {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

async function queryCount(dataset, where) {
  try {
    const rows = await soql(dataset, { "$select": "count(*)", "$where": where });
    return Array.isArray(rows) && rows.length === 1 ? count(rows[0]?.count) : null;
  } catch {
    return null;
  }
}

// Counts the record has for each hazard. No model, no judgement, just queries.
export async function evidenceFor(c) {
  const circle = `within_circle(point, ${c.lat}, ${c.lon}, ${RADIUS})`;
  const since1 = new Date(Date.now() - 365 * 24 * 3600 * 1000).toISOString().slice(0, 19);
  const since5 = new Date(Date.now() - 5 * 365 * 24 * 3600 * 1000).toISOString().slice(0, 19);
  const crossings = CROSSING_ACTIONS.map((a) => `'${a}'`).join(",");

  const crossingQuery = queryCount(
    DS_CRASHES, `${circle} AND collision_datetime > '${since5}' AND ped_action in(${crossings})`,
  );

  const serviceQueries = HAZARDS.map((h) =>
    h.services.length
      ? queryCount(
          DS_311,
          `${circle} AND requested_datetime > '${since1}' ` +
          `AND service_name in(${h.services.map((s) => `'${s}'`).join(",")})`,
        )
      : Promise.resolve(0),
  );

  const [crossing, ...services] = await Promise.all([crossingQuery, ...serviceQueries]);
  return Object.fromEntries(
    HAZARDS.map((h, i) => [
      h.key,
      {
        reports311: services[i],
        crossingCollisions: h.crossingCollisions ? crossing : 0,
      },
    ]),
  );
}

// The whole labelling rule, in one place, so it can be read and disputed.
//
//   CONFIRMED  the model saw it and the record backs it
//   CANDIDATE  the model flagged it without sufficient record support
//   REPORTED   311 reports reached the threshold without a visual flag
//
// A CANDIDATE is an observation, not a finding, and downstream copy has to keep
// treating it that way.
export function label(flagged, ev) {
  const reports = count(ev?.reports311);
  const collisions = count(ev?.crossingCollisions);
  const reported = reports !== null && reports >= MIN_311;
  const supported = reported || (collisions !== null && collisions >= MIN_CRASH);
  if (flagged === true) return supported ? "CONFIRMED" : "CANDIDATE";
  return reported ? "REPORTED" : null;
}

// A 311-only report survives an unavailable audit. It never counts as
// something the model saw, including in the manifest replay.
export function hazardEvidence(hazards) {
  const audited = hazards?.audited === true && !hazards.skipped;
  const items = Array.isArray(hazards?.items) ? hazards.items : [];
  const visual = audited ? items.filter((h) => h.verdict === "CONFIRMED" || h.verdict === "CANDIDATE") : [];
  return { audited, visual, reported: items.filter((h) => h.verdict === "REPORTED") };
}

function detailFor(h, ev) {
  const bits = [];
  // "3 311 reports in 12 months" reads as the single number 3311, on the page
  // and out loud. The buffer word is the fix, not a space: a screen reader runs
  // "3" and "311" together whatever whitespace sits between them. This is the
  // wording city.js, cred.js, page.js and the letter prompt already use, so the
  // site now says it one way everywhere.
  if (ev.reports311) {
    bits.push(
      `${ev.reports311} street-condition 311 report${ev.reports311 === 1 ? "" : "s"} in 12 months`,
    );
  }
  if (ev.crossingCollisions)
    bits.push(
      `${ev.crossingCollisions} pedestrian crossing collision${ev.crossingCollisions === 1 ? "" : "s"} in 5 years`,
    );
  if (ev.reports311 === null) bits.push("311 count unavailable");
  if (ev.crossingCollisions === null) bits.push("crossing collision count unavailable");
  return bits.join(", ") || "no supporting records within 80 meters";
}

// The assembly, with no model and no network in it. Given what the model saw
// (or null, when the audit call failed) and what the record holds, produce the
// stored hazards record. The Worker's corroborate() and the offline batch both
// end here, which is what makes a batch-audited record the same record.
export function assemble(flags, evidence) {
  const items = [];
  const audited = HAZARDS.every(({ key }) => typeof flags?.[key] === "boolean");
  const unavailableQueries = new Set();
  for (const h of HAZARDS) {
    const raw = evidence?.[h.key];
    const ev = {
      reports311: h.services.length ? count(raw?.reports311) : 0,
      crossingCollisions: h.crossingCollisions ? count(raw?.crossingCollisions) : 0,
    };
    // A single collision query feeds both crossing hazards. Count it once,
    // even if neither hazard produced a row for the page.
    if (ev.reports311 === null) unavailableQueries.add(`${h.key}.reports311`);
    if (ev.crossingCollisions === null) unavailableQueries.add("crossingCollisions");
    const verdict = label(audited && flags[h.key], ev);
    if (!verdict) continue;
    items.push({
      key: h.key,
      label: h.label,
      verdict,
      reports311: ev.reports311,
      crossingCollisions: ev.crossingCollisions,
      detail: detailFor(h, ev),
    });
  }

  const order = { CONFIRMED: 0, CANDIDATE: 1, REPORTED: 2 };
  items.sort((a, b) => order[a.verdict] - order[b.verdict]);

  return {
    source: "live",
    version: HAZARD_VERSION,
    audited,
    unavailableQueries: [...unavailableQueries],
    items,
    confirmed: items.filter((i) => i.verdict === "CONFIRMED").length,
    candidates: items.filter((i) => i.verdict === "CANDIDATE").length,
    reported: items.filter((i) => i.verdict === "REPORTED").length,
  };
}

export async function corroborate(c, todayBytes, env) {
  // The audit and the record queries do not depend on each other, so they run
  // together. If the audit fails, the record half still produces REPORTED rows.
  const [flags, evidence] = await Promise.all([
    auditFrame(todayBytes, c, env).catch(() => null),
    evidenceFor(c),
  ]);
  return assemble(flags, evidence);
}
