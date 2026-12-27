// Exercise the real import, attribution and rendering paths with local replies.
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { credCheck } from "../src/cred.js";
import { CORNERS } from "../src/data.js";
import { HAZARDS, assemble, corroborate, evidenceFor, flagsFrom } from "../src/hazards.js";
import { buildLetterPrompt } from "../src/letterprompt.js";
import { buildManifest } from "../src/manifest.js";
import { PAGE } from "../src/page.js";

const corner = CORNERS["16th-mission"];
const answer = () => Object.fromEntries(HAZARDS.map(({ key }) => [key, { present: false }]));
const frame = new Uint8Array([0]);
const vision = (hazards) => buildManifest({ hazards }).stages.vision;
const auditLane = (hazards) => credCheck({ hazards }).lanes.find((lane) => lane.key === "audit");

// No endpoint is contacted. A real query must still select the intended fixture.
function fixtures(t, model, records) {
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = new URL(url);
    if (u.hostname === "generativelanguage.googleapis.com") {
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(model) }] } }] });
    }
    const where = u.searchParams.get("$where");
    return records(where);
  });
}

test("both audit transports require four literal booleans, including explicit negatives", () => {
  for (const bad of ["false", "true", 0, 1, null, undefined, {}, []]) {
    assert.throws(() => flagsFrom({ ...answer(), lighting: { present: bad } }), /lighting.present/);
  }
  assert.throws(() => flagsFrom({}), /faded_crosswalk.present/);
  const flags = flagsFrom({ ...answer(), lighting: { present: false, note: "ignored" }, extra: true });
  assert.deepEqual(flags, { faded_crosswalk: false, turning_conflict: false, lighting: false, curb_sidewalk: false });
  assert.equal(assemble({ ...flags, lighting: "false" }, {}).audited, false);
});

test("a string false cannot turn three lighting reports into a confirmed visual hazard", async (t) => {
  const model = { ...answer(), lighting: { present: "false" }, faded_crosswalk: { present: true } };
  fixtures(t, model, (where) => Response.json([{ count: where.includes("Streetlights") ? "3" : "0" }]));
  const result = await corroborate(corner, frame, {});
  assert.equal(result.audited, false);
  assert.deepEqual(result.items.map((h) => [h.key, h.verdict]), [["lighting", "REPORTED"]]);
  assert.equal(auditLane(result).hit, false);
  assert.equal(auditLane(result).pending, true);
  assert.equal(vision(result).ran, false);
  const { prompt } = buildLetterPrompt(corner, { hazards: result });
  assert.match(prompt, /3 street-condition 311 reports in 12 months/);
  assert.doesNotMatch(prompt, /visual audit did not find|audit flagged|records are silent/i);
});

test("a valid all-false audit with zero counts differs from missing observations", async (t) => {
  fixtures(t, answer(), () => Response.json([{ count: "0" }]));
  const result = await corroborate(corner, frame, {});
  assert.deepEqual(result.unavailableQueries, []);
  assert.equal(vision(result).ran, true);
  assert.equal(vision(result).zonesFlagged, 0);
  assert.equal(auditLane(result).pending, false);
  assert.match(auditLane(result).detail, /flagged no zones/);
  for (const absent of [null, { skipped: "records only" }, { audited: false, items: [{ verdict: "CONFIRMED" }] }]) {
    assert.equal(auditLane(absent).hit, false);
    assert.equal(auditLane(absent).pending, true);
    assert.equal(vision(absent).ran, false);
  }
});

test("failed or malformed counts remain unknown even when there is no hazard row", async (t) => {
  let reply;
  fixtures(t, answer(), () => reply());
  for (const rows of [[], [{}], [{ count: "0" }, { count: "3" }], ...[
    "3 reports", "-1", "", null, false, 3.5, Number.MAX_SAFE_INTEGER + 1,
  ].map((count) => [{ count }])]) {
    reply = () => Response.json(rows);
    const ev = await evidenceFor(corner);
    assert.equal(ev.lighting.reports311, null);
    assert.equal(ev.faded_crosswalk.crossingCollisions, null);
  }
  reply = () => { throw new Error("offline"); };
  const result = await corroborate(corner, frame, {});
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.unavailableQueries, [
    "faded_crosswalk.reports311", "crossingCollisions", "lighting.reports311", "curb_sidewalk.reports311",
  ]);
  assert.deepEqual(vision(result).unavailableQueries, result.unavailableQueries);
});

test("partial records retain valid support and never put a 311-only label in the vision replay", async (t) => {
  const model = { ...answer(), faded_crosswalk: { present: true }, lighting: { present: true } };
  fixtures(t, model, (where) => {
    if (where.includes("ped_action")) return Response.json([{ count: 1 }]);
    if (where.includes("Color Curb")) return Response.json([{ count: "3" }]);
    return new Response("", { status: 503 });
  });
  const result = await corroborate(corner, frame, {});
  const [confirmed, candidate, reported] = result.items;
  assert.equal(confirmed.verdict, "CONFIRMED");
  assert.equal(confirmed.crossingCollisions, 1);
  assert.equal(confirmed.reports311, null);
  assert.equal(candidate.verdict, "CANDIDATE");
  assert.match(candidate.detail, /311 count unavailable/);
  assert.equal(reported.verdict, "REPORTED");
  assert.deepEqual(vision(result).labels, [confirmed.label, candidate.label]);
  assert.equal(vision(result).reported, 1);
  const { prompt } = buildLetterPrompt(corner, { hazards: result });
  assert.doesNotMatch(prompt, /does not yet appear in city records|did not find it in the photograph/i);
});

test("the rendered panel discloses missing queries and the limits of older cached audits", async () => {
  // Execute just the inline loader that the browser receives. No browser or Worker needed.
  const loader = PAGE(corner).match(/LANE_LOADERS\.hazards = [\s\S]*?\n\}\);/)[0];
  async function render(data, swap = false) {
    const panel = { hidden: true };
    const context = {
      LANE_LOADERS: {}, X: "", IMG: false, window: {}, esc: String, visualAuditAvailable: undefined,
      fetch: async () => Response.json(data),
      el: (id) => id === "hz" ? panel : { classList: { contains: () => true } },
      cfSet: (_key, done) => { panel.audited = done; },
    };
    const pending = runInNewContext(loader + "\nLANE_LOADERS.hazards()", context);
    if (swap) context.X = "?x=another-corner";
    await pending;
    return panel;
  }
  const failed = await render({ audited: false, items: [], unavailableQueries: ["crossingCollisions"] });
  assert.equal(failed.hidden, false);
  assert.equal(failed.audited, false);
  assert.match(failed.innerHTML, /1 city record query unavailable/);
  assert.match((await render({ audited: true, items: [] })).innerHTML, /coverage are unknown/);
  assert.equal((await render({ audited: true, items: [], unavailableQueries: [] })).hidden, true);
  assert.deepEqual(await render({ audited: false }, true), { hidden: true }, "ignore the previous corner");
});
