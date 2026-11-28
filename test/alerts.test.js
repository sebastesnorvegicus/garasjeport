import { test } from "node:test";
import assert from "node:assert/strict";
import { nextOsloTime, planAlerts, pushoverMessage, readAlertConfig, snoozePage, stillRelevant } from "../src/logic.js";

const cfg = readAlertConfig({
  PUSHOVER_TOKEN: "app-tok",
  PUSHOVER_USER: "user-key",
  ALERT_ACTION_KEY: "key",
  WORKER_URL: "https://w.example/",
  APP_URL: "https://app.example/",
});
const MIN = 60_000;
// 7. nov 2026 12:00 i Oslo (vintertid, UTC+1)
const t0 = Date.parse("2026-11-07T11:00:00Z");

// Kjører planAlerts minutt for minutt og samler varslene.
function simulate({ from = t0, minutes, statusAt = () => "open", packetEvery = 10, snoozeAt = null }) {
  let alert = null;
  const sent = [];
  let lastPacketAt = from;
  for (let m = 0; m <= minutes; m++) {
    const now = from + m * MIN;
    if (packetEvery && m % packetEvery === 0) lastPacketAt = now;
    if (snoozeAt === m) alert = { ...alert, snoozedAt: now };
    const r = planAlerts({ alert, status: statusAt(m), lastPacketAt, now, cfg });
    alert = r.alert;
    for (const msg of r.messages) sent.push([m, msg.kind]);
  }
  return sent;
}

test("nextOsloTime finner neste 22:00 i norsk tid, også over sommertid", () => {
  assert.equal(new Date(nextOsloTime(t0, [22, 0])).toISOString(), "2026-11-07T21:00:00.000Z");
  // etter 22:00 blir det neste dag
  assert.equal(new Date(nextOsloTime(Date.parse("2026-11-07T21:30:00Z"), [22, 0])).toISOString(), "2026-11-08T21:00:00.000Z");
  assert.equal(new Date(nextOsloTime(Date.parse("2026-07-01T10:00:00Z"), [22, 0])).toISOString(), "2026-07-01T20:00:00.000Z");
});

test("åpen port: varsel etter 15 min, én påminnelse, så kveldsvarsel kl. 22 og ingenting mer", () => {
  const sent = simulate({ minutes: 14 * 60 });
  assert.deepEqual(sent, [[15, "open"], [75, "reminder"], [600, "evening"]]);
});

test("«Jeg er i garasjen» stopper varslene, men kveldsvarselet kommer likevel", () => {
  const sent = simulate({ minutes: 14 * 60, snoozeAt: 20 });
  assert.deepEqual(sent, [[15, "open"], [600, "evening"]]);
});

test("pause før første varsel gir ingen varsler før kveld", () => {
  const sent = simulate({ minutes: 9 * 60, snoozeAt: 5 });
  assert.deepEqual(sent, []);
});

test("lukket etter varsel gir «lukket»-melding, og ny åpning starter på nytt", () => {
  const sent = simulate({ minutes: 60, statusAt: (m) => (m < 20 ? "open" : m < 30 ? "closed" : "open") });
  assert.deepEqual(sent, [[15, "open"], [20, "closed"], [45, "open"]]);
});

test("kort åpning gir ingen varsler i det hele tatt", () => {
  const sent = simulate({ minutes: 60, statusAt: (m) => (m < 10 ? "open" : "closed") });
  assert.deepEqual(sent, []);
});

test("halvåpen eller sensorfeil teller som ikke lukket", () => {
  assert.deepEqual(simulate({ minutes: 20, statusAt: () => "moving" }), [[15, "open"]]);
  assert.deepEqual(simulate({ minutes: 20, statusAt: () => "error" }), [[15, "open"]]);
});

test("åpnet like før 22: ett kveldsvarsel i stedet for vanlig varsel", () => {
  const from = Date.parse("2026-11-07T20:55:00Z"); // 21:55
  const sent = simulate({ from, minutes: 120 });
  assert.deepEqual(sent, [[15, "evening"]]);
});

test("stille node: ett varsel etter 60 min, og beskjed når kontakten er tilbake", () => {
  let alert = null;
  const at = (m) => t0 + m * MIN;
  const step = (m, status, last) => {
    const r = planAlerts({ alert, status, lastPacketAt: at(last), now: at(m), cfg });
    alert = r.alert;
    return r;
  };
  step(0, "closed", 0);
  assert.equal(step(59, "unknown", 0).messages.length, 0);
  const r1 = step(60, "unknown", 0);
  assert.deepEqual(r1.messages.map((x) => x.kind), ["stale"]);
  assert.equal(r1.messages[0].lastStatus, "closed");
  assert.equal(step(120, "unknown", 0).messages.length, 0);
  assert.deepEqual(step(130, "closed", 130).messages.map((x) => x.kind), ["contact"]);
});

test("åpen port som slutter å melde gir ikke alarm hvert sekund", () => {
  // Åpen, varsel sendt, så stille node: status blir ukjent.
  let alert = null;
  const at = (m) => t0 + m * MIN;
  const step = (m, status, last) => {
    const r = planAlerts({ alert, status, lastPacketAt: at(last), now: at(m), cfg });
    alert = r.alert;
    return r;
  };
  step(0, "open", 0);
  step(16, "open", 10);
  const r = step(200, "unknown", 10); // påminnelsen hadde frist ved 76
  assert.deepEqual(r.messages.map((x) => x.kind), ["stale"]);
  assert.equal(r.nextAt, null);
  // Kontakten tilbake, fortsatt åpen: påminnelsen kommer da
  const back = step(201, "open", 201);
  assert.deepEqual(back.messages.map((x) => x.kind), ["contact", "reminder"]);
});

test("neste alarm settes til første tidspunkt noe kan skje", () => {
  const r = planAlerts({ alert: null, status: "open", lastPacketAt: t0, now: t0, cfg });
  assert.equal(r.nextAt, t0 + 15 * MIN);
  const c = planAlerts({ alert: null, status: "closed", lastPacketAt: t0, now: t0, cfg });
  assert.equal(c.nextAt, t0 + 60 * MIN); // bare stillhets-sjekken
});

test("Pushover-melding lenker til pausesiden, og andre varsler lenker til appen", () => {
  const body = pushoverMessage({ kind: "open", status: "open", openSince: t0 }, cfg, t0 + 15 * MIN);
  assert.equal(body.token, "app-tok");
  assert.equal(body.user, "user-key");
  assert.equal(body.title, "Garasjeporten står åpen");
  assert.match(body.message, /Åpen siden kl\. 12:00 \(15 min\)/);
  assert.equal(body.url, "https://w.example/alert/snooze?key=key");
  assert.equal(body.url_title, "Jeg er i garasjen");
  assert.equal(body.priority, "0");
  const evening = pushoverMessage({ kind: "evening", status: "open", openSince: t0 }, cfg, t0);
  assert.equal(evening.priority, "1");
  assert.equal(evening.url, "https://app.example/");
  assert.equal(pushoverMessage({ kind: "closed", openSince: t0 }, cfg, t0).priority, "-1");
});

test("pausesiden viser knapp med nøkkel, og escaper verdier", () => {
  const html = snoozePage({ key: 'a"b', state: "ask", appUrl: "https://app.example/" });
  assert.match(html, /<form method="post">/);
  assert.match(html, /value="a&#34;b"/);
  assert.doesNotMatch(snoozePage({ key: "x", state: "denied" }), /<form/);
});

test("varsler er av uten Pushover-nøkler", () => {
  assert.equal(readAlertConfig({}).enabled, false);
  assert.equal(readAlertConfig({ PUSHOVER_TOKEN: "x" }).enabled, false);
});

test("lukk og åpne mellom to sjekker: ny åpning uten gammel pause, og «lukket» for den gamle", () => {
  let r = planAlerts({ alert: null, status: "open", lastPacketAt: t0, now: t0, cfg });
  r = planAlerts({ alert: r.alert, status: "open", lastPacketAt: t0 + 16 * MIN, now: t0 + 16 * MIN, cfg });
  assert.deepEqual(r.messages.map((m) => m.kind), ["open"]);
  const paused = { ...r.alert, snoozedAt: t0 + 17 * MIN };
  // Porten ble lukket ved 20 min og åpnet igjen; sjekken ser bare at den står åpen
  const now = t0 + 21 * MIN;
  const after = planAlerts({ alert: paused, status: "open", lastPacketAt: now, now, cfg, closedAt: t0 + 20 * MIN });
  assert.deepEqual(after.messages.map((m) => m.kind), ["closed"]);
  assert.equal(after.alert.openSince, now);
  assert.equal(after.alert.snoozedAt, undefined);
  assert.equal(after.alert.firstAt, undefined);
});

test("varsler som venter på nytt forsøk, kastes når de ikke lenger stemmer", () => {
  const open = { kind: "open", openSince: t0 };
  assert.equal(stillRelevant(open, { openSince: t0 }, "open"), true);
  assert.equal(stillRelevant(open, { openSince: t0, snoozedAt: t0 + 1 }, "open"), false);
  assert.equal(stillRelevant(open, {}, "closed"), false);
  assert.equal(stillRelevant(open, { openSince: t0 + 5 * MIN }, "open"), false); // ny åpning
  const evening = { kind: "evening", openSince: t0 };
  assert.equal(stillRelevant(evening, { openSince: t0, snoozedAt: t0 + 1 }, "open"), true);
  assert.equal(stillRelevant({ kind: "stale" }, {}, "open"), false);
  assert.equal(stillRelevant({ kind: "closed", openSince: t0 }, {}, "closed"), true);
});
