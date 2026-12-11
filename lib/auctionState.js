// One channel's donation auction: the lots, the donations waiting to be placed and the ones already
// placed, and the timer. A state machine with no sockets and no clock of its own -
// realtime/auctionManager.js owns the connections, passes `now` in, and persists toStored() on every
// change. Every method returns { ok: true, ... } or { ok: false, error: "<locale key suffix>" }.
//
// A donation is placed by the streamer, not by us: the text is a guess at a lot ("В «Celeste»"),
// and the streamer picks - into a lot, into a new lot, split across several, or a random one. A
// placed donation can be taken back (undo), which subtracts exactly what it added and removes a lot
// it created if nothing else is left on it.
//
// Luck (lib/auctionLuck.js): a donation is lucky when its text carries a keyword and its sum is at
// least the minimum. It may be rolled once, while it waits; the multiplied sum is what it then
// places. A x0 burns it on the spot - it is done and places nothing.
//
// Amounts are in the auction's currency (`value`); `original` keeps what the platform said. A
// donation whose currency could not be converted has `value: null` and cannot be placed until the
// streamer types a sum for it (setValue) - never silently 1:1.
const Luck = require("./auctionLuck");

const MAX_LOTS = 300;
const MAX_DONATIONS = 400; // pending ones are never dropped; finished ones beyond this go first
const MAX_SEEN = 1000;
const MAX_NAME = 120;
const MAX_AMOUNT = 1e9;
// Copies of one event would arrive within a few hundred milliseconds; two presses of the test
// button by a person are further apart than this (lib/auctionDonations.js, testKey).
const TEST_REPEAT_MS = 1500;

const DEFAULT_TIMER = {
  startMin: 20,
  maxMin: 60,
  rules: {
    donation: { sec: 60, ifLeftMin: 2 },
    leader: { sec: 0, ifLeftMin: 0 },
    lot: { sec: 0, ifLeftMin: 0 },
  },
};

const round2 = (n) => Math.round(n * 100) / 100;

function normalizeName(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function cleanName(text) {
  return String(text || "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME);
}

function validAmount(n) {
  return Number.isFinite(n) && n >= 0 && n <= MAX_AMOUNT;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

function normalizeTimer(input) {
  const src = input && typeof input === "object" ? input : {};
  const rules = {};
  for (const key of Object.keys(DEFAULT_TIMER.rules)) {
    const r = (src.rules && src.rules[key]) || {};
    const d = DEFAULT_TIMER.rules[key];
    rules[key] = { sec: clampInt(r.sec, 0, 3600, d.sec), ifLeftMin: clampInt(r.ifLeftMin, 0, 600, d.ifLeftMin) };
  }
  const startMin = clampInt(src.startMin, 1, 600, DEFAULT_TIMER.startMin);
  return { startMin, maxMin: Math.max(startMin, clampInt(src.maxMin, 1, 1440, DEFAULT_TIMER.maxMin)), rules };
}

class AuctionState {
  constructor({ onChange = () => {} } = {}) {
    this.onChange = onChange;
    this.lots = [];
    this.donations = [];
    this.seen = [];
    this.nextLotId = 1;
    this.nextDonationId = 1;
    this.timer = { running: false, endsAt: null, remainingMs: null };
    this.winner = null; // { lotId, name, amount, at, mode }
    this.timerConfig = normalizeTimer(null);
    this.recentTests = new Map(); // testKey -> when (memory only)
  }

  // --- persistence ---------------------------------------------------------------------------------

  toStored() {
    return {
      lots: this.lots,
      donations: this.donations,
      seen: this.seen.slice(-MAX_SEEN),
      nextLotId: this.nextLotId,
      nextDonationId: this.nextDonationId,
      timer: this.timer,
      winner: this.winner,
    };
  }

  restore(stored) {
    if (!stored || typeof stored !== "object") return;
    this.lots = Array.isArray(stored.lots) ? stored.lots : [];
    this.donations = Array.isArray(stored.donations) ? stored.donations : [];
    this.seen = Array.isArray(stored.seen) ? stored.seen : [];
    this.nextLotId = Number.isInteger(stored.nextLotId) ? stored.nextLotId : this.lots.reduce((m, l) => Math.max(m, l.id + 1), 1);
    this.nextDonationId = Number.isInteger(stored.nextDonationId) ? stored.nextDonationId : 1;
    if (stored.timer && typeof stored.timer === "object") this.timer = stored.timer;
    this.winner = stored.winner || null;
  }

  setTimerConfig(config) {
    this.timerConfig = normalizeTimer(config);
  }

  changed() {
    this.onChange();
  }

  // --- reading -------------------------------------------------------------------------------------

  lot(id) {
    return this.lots.find((l) => l.id === id) || null;
  }

  donation(id) {
    return this.donations.find((d) => d.id === id) || null;
  }

  leaderId() {
    let best = null;
    for (const l of this.lots) if (l.amount > 0 && (!best || l.amount > best.amount)) best = l;
    return best ? best.id : null;
  }

  static effectiveValue(d) {
    if (d.value === null || d.value === undefined) return null;
    return d.roll ? d.roll.after : d.value;
  }

  // The lot the donation's text names, or null: "#3" first, then the name itself, then a lot whose
  // name the text contains (the longest such name wins: "Elden Ring" over "Ring").
  suggest(donation) {
    const text = donation.rest !== undefined ? donation.rest : donation.message;
    const hash = String(text || "").match(/(?:^|\s)#(\d{1,4})(?!\d)/);
    if (hash) {
      const byId = this.lot(Number(hash[1]));
      if (byId) return byId.id;
    }
    const norm = normalizeName(text);
    if (!norm) return null;
    const exact = this.lots.find((l) => normalizeName(l.name) === norm);
    if (exact) return exact.id;
    const padded = ` ${norm} `;
    let best = null;
    for (const l of this.lots) {
      const name = normalizeName(l.name);
      if (name.length < 3) continue;
      if (padded.includes(` ${name} `) && (!best || name.length > best.len)) best = { id: l.id, len: name.length };
    }
    if (best) return best.id;
    // The other way round: "элден" for "Elden Ring" is not guessed, but a text that is the start of a
    // single lot's name is ("hollow" -> "Hollow Knight").
    if (norm.length >= 4) {
      const starts = this.lots.filter((l) => normalizeName(l.name).startsWith(norm));
      if (starts.length === 1) return starts[0].id;
    }
    return null;
  }

  remainingMs(now) {
    if (this.timer.running && this.timer.endsAt) return Math.max(0, this.timer.endsAt - now);
    if (Number.isFinite(this.timer.remainingMs)) return this.timer.remainingMs;
    return this.timerConfig.startMin * 60000;
  }

  snapshot(now) {
    const pending = this.donations.filter((d) => d.status === "pending").reverse();
    const done = this.donations.filter((d) => d.status !== "pending").sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)).slice(0, 150);
    return {
      lots: this.lots,
      pending: pending.map((d) => ({ ...d, suggest: this.suggest(d) })),
      done,
      timer: { running: this.timer.running, remainingMs: this.remainingMs(now), endsAt: this.timer.running ? this.timer.endsAt : null, config: this.timerConfig },
      leaderId: this.leaderId(),
      winner: this.winner,
    };
  }

  // --- timer ---------------------------------------------------------------------------------------

  // The rule's seconds are added when the timer runs and has at most `ifLeftMin` left (0 = always),
  // up to the ceiling.
  bump(ruleKey, now) {
    const rule = this.timerConfig.rules[ruleKey];
    if (!rule || !(rule.sec > 0) || !this.timer.running) return false;
    const left = this.remainingMs(now);
    if (left <= 0) return false;
    if (rule.ifLeftMin > 0 && left > rule.ifLeftMin * 60000) return false;
    const next = Math.min(left + rule.sec * 1000, this.timerConfig.maxMin * 60000);
    if (next <= left) return false;
    this.timer.endsAt = now + next;
    return true;
  }

  timerStart(now) {
    if (this.timer.running) return { ok: false, error: "timerRunning" };
    const left = this.remainingMs(now);
    this.timer = { running: true, endsAt: now + (left > 0 ? left : this.timerConfig.startMin * 60000), remainingMs: null };
    this.changed();
    return { ok: true };
  }

  timerPause(now) {
    if (!this.timer.running) return { ok: false, error: "timerStopped" };
    this.timer = { running: false, endsAt: null, remainingMs: this.remainingMs(now) };
    this.changed();
    return { ok: true };
  }

  // Manual +/- minutes ignore the ceiling: the streamer is the one who set it.
  timerAdd(seconds, now) {
    const sec = clampInt(seconds, -3600, 3600, 0);
    if (!sec) return { ok: false, error: "bad" };
    const left = Math.max(0, this.remainingMs(now) + sec * 1000);
    if (this.timer.running) this.timer.endsAt = now + left;
    else this.timer.remainingMs = left;
    this.changed();
    return { ok: true };
  }

  timerReset() {
    this.timer = { running: false, endsAt: null, remainingMs: this.timerConfig.startMin * 60000 };
    this.changed();
    return { ok: true };
  }

  // --- donations -----------------------------------------------------------------------------------

  // input: { dedupeKey, platform, donor, message, original: {value, currency} | null,
  //          value: number | null, manual }
  // luck: { enabled, keywords, minAmount }
  addDonation(input, { luck, now }) {
    if (input.testKey) {
      const last = this.recentTests.get(input.testKey);
      this.recentTests.set(input.testKey, now);
      if (last !== undefined && now - last < TEST_REPEAT_MS) return { ok: false, error: "duplicate" };
      if (this.recentTests.size > 100) this.recentTests.delete(this.recentTests.keys().next().value);
    }
    if (input.dedupeKey) {
      if (this.seen.includes(input.dedupeKey)) return { ok: false, error: "duplicate" };
      this.seen.push(input.dedupeKey);
      if (this.seen.length > MAX_SEEN) this.seen.splice(0, this.seen.length - MAX_SEEN);
    }
    const read = Luck.readLuck(input.message || "", luck && luck.keywords);
    const value = Number.isFinite(input.value) && input.value >= 0 ? round2(input.value) : null;
    const lucky = Boolean(luck && luck.enabled && read.lucky && value !== null && value >= (luck.minAmount || 0) && value > 0);
    const d = {
      id: this.nextDonationId++,
      platform: input.platform || "manual",
      donor: input.donor || "",
      message: input.message || "",
      rest: lucky ? read.rest : (input.message || "").trim(),
      original: input.original || null,
      value,
      lucky,
      animation: lucky ? read.animation : null,
      roll: null,
      status: "pending",
      assignments: [],
      at: now,
      doneAt: null,
      manual: Boolean(input.manual),
      test: Boolean(input.test),
    };
    this.donations.push(d);
    this.trim();
    this.bump("donation", now);
    this.changed();
    return { ok: true, donation: d };
  }

  trim() {
    let excess = this.donations.length - MAX_DONATIONS;
    if (excess <= 0) return;
    this.donations = this.donations.filter((d) => {
      if (excess > 0 && d.status !== "pending") {
        excess--;
        return false;
      }
      return true;
    });
  }

  pendingDonation(id) {
    const d = this.donation(id);
    if (!d) return { error: "noDonation" };
    if (d.status !== "pending") return { error: "notPending" };
    return { d };
  }

  // The streamer types the sum of a donation whose currency could not be converted.
  setValue(id, value) {
    const { d, error } = this.pendingDonation(id);
    if (error) return { ok: false, error };
    const n = Number(value);
    if (!validAmount(n) || d.roll) return { ok: false, error: "bad" };
    d.value = round2(n);
    this.changed();
    return { ok: true };
  }

  // Luck: the outcome is chosen here, from the odds and a uniform u, before any animation.
  roll(id, { odds, u, now }) {
    const { d, error } = this.pendingDonation(id);
    if (error) return { ok: false, error };
    if (!d.lucky) return { ok: false, error: "notLucky" };
    if (d.roll) return { ok: false, error: "rolled" };
    if (d.value === null) return { ok: false, error: "noValue" };
    const list = Luck.normalizeOdds(odds);
    const index = Luck.pick(list, u);
    if (index < 0) return { ok: false, error: "bad" };
    const m = list[index].m;
    d.roll = { m, index, odds: list, before: d.value, after: Luck.apply(d.value, m), at: now };
    if (m === 0) {
      d.status = "burned";
      d.doneAt = now;
    }
    this.changed();
    return { ok: true, donation: d };
  }

  // Places `parts` = [{ lotId | newName, value }] of a pending donation; the values must add up to
  // the donation's (effective) sum.
  place(id, parts, now) {
    const { d, error } = this.pendingDonation(id);
    if (error) return { ok: false, error };
    const total = AuctionState.effectiveValue(d);
    if (total === null) return { ok: false, error: "noValue" };
    if (!Array.isArray(parts) || !parts.length || parts.length > 20) return { ok: false, error: "bad" };
    let sum = 0;
    for (const p of parts) {
      if (!validAmount(p.value)) return { ok: false, error: "bad" };
      if (p.lotId !== undefined && p.lotId !== null && !this.lot(p.lotId)) return { ok: false, error: "noLot" };
      if ((p.lotId === undefined || p.lotId === null) && !cleanName(p.newName)) return { ok: false, error: "noName" };
      sum += p.value;
    }
    if (Math.abs(round2(sum) - total) > 0.01) return { ok: false, error: "splitSum" };
    const leaderBefore = this.leaderId();
    const newLots = parts.filter((p) => p.lotId === undefined || p.lotId === null).length;
    if (this.lots.length + newLots > MAX_LOTS) return { ok: false, error: "tooManyLots" };

    const gainShare = d.roll ? (d.roll.after - d.roll.before) / (d.roll.after || 1) : 0;
    for (const p of parts) {
      let lot;
      let created = false;
      if (p.lotId === undefined || p.lotId === null) {
        lot = this.createLot(cleanName(p.newName), 0, now, d.id);
        created = true;
      } else lot = this.lot(p.lotId);
      const value = round2(p.value);
      const gain = round2(value * gainShare);
      lot.amount = round2(lot.amount + value);
      if (gain) lot.luckGain = round2((lot.luckGain || 0) + gain);
      d.assignments.push({ lotId: lot.id, value, gain, created });
    }
    d.status = "done";
    d.doneAt = now;
    if (newLots) this.bump("lot", now);
    if (this.leaderId() !== leaderBefore && this.leaderId() !== null) this.bump("leader", now);
    this.changed();
    return { ok: true };
  }

  assign(id, lotId, now) {
    const d = this.donation(id);
    return this.place(id, [{ lotId, value: d ? AuctionState.effectiveValue(d) : 0 }], now);
  }

  newLotFrom(id, name, now) {
    const d = this.donation(id);
    if (!d) return { ok: false, error: "noDonation" };
    const lotName = cleanName(name) || cleanName(d.rest) || cleanName(d.message) || cleanName(d.donor);
    return this.place(id, [{ newName: lotName || `#${this.nextLotId}`, value: AuctionState.effectiveValue(d) }], now);
  }

  random(id, u, now) {
    const live = this.lots;
    if (!live.length) return { ok: false, error: "noLots" };
    const lot = live[Math.min(live.length - 1, Math.floor(u * live.length))];
    return this.assign(id, lot.id, now);
  }

  dismiss(id, now) {
    const { d, error } = this.pendingDonation(id);
    if (error) return { ok: false, error };
    d.status = "dismissed";
    d.doneAt = now;
    this.changed();
    return { ok: true };
  }

  // Takes a placed (or dismissed / burned) donation back to waiting. A placed one subtracts exactly
  // what it added; a lot it created goes away when nothing is left on it. A burned one stays
  // burned - luck is rolled once.
  undo(id) {
    const d = this.donation(id);
    if (!d) return { ok: false, error: "noDonation" };
    if (d.status === "pending") return { ok: false, error: "pending" };
    if (d.status === "burned") return { ok: false, error: "burned" };
    for (const a of d.assignments) {
      const lot = this.lot(a.lotId);
      if (!lot) continue;
      lot.amount = Math.max(0, round2(lot.amount - a.value));
      if (a.gain) lot.luckGain = Math.max(0, round2((lot.luckGain || 0) - a.gain));
      if (a.created && lot.amount === 0) this.lots = this.lots.filter((l) => l !== lot);
    }
    d.assignments = [];
    d.status = "pending";
    d.doneAt = null;
    this.changed();
    return { ok: true };
  }

  // --- lots ----------------------------------------------------------------------------------------

  createLot(name, amount, now, fromDonation = null) {
    const lot = { id: this.nextLotId++, name, amount: round2(amount), luckGain: 0, info: null, createdAt: now, fromDonation };
    this.lots.push(lot);
    return lot;
  }

  // A lot typed by hand. The same name again adds to the existing lot instead of making a twin.
  addLot(name, amount, now) {
    const clean = cleanName(name);
    const n = amount === undefined || amount === null || amount === "" ? 0 : Number(amount);
    if (!clean) return { ok: false, error: "noName" };
    if (!validAmount(n)) return { ok: false, error: "bad" };
    const norm = normalizeName(clean);
    const twin = norm ? this.lots.find((l) => normalizeName(l.name) === norm) : null;
    const leaderBefore = this.leaderId();
    if (twin) {
      twin.amount = round2(twin.amount + n);
    } else {
      if (this.lots.length >= MAX_LOTS) return { ok: false, error: "tooManyLots" };
      this.createLot(clean, n, now);
      this.bump("lot", now);
    }
    if (this.leaderId() !== leaderBefore && this.leaderId() !== null) this.bump("leader", now);
    this.changed();
    return { ok: true, lot: twin || this.lots[this.lots.length - 1], merged: Boolean(twin) };
  }

  // "+500", "-200", "+10%" (of the lot's current sum, rounded), or a plain number = set.
  adjustLot(id, expr, now) {
    const lot = this.lot(id);
    if (!lot) return { ok: false, error: "noLot" };
    const text = String(expr || "").replace(/\s+/g, "").replace(",", ".");
    const m = text.match(/^([+-]?)(\d+(?:\.\d+)?)(%?)$/);
    if (!m) return { ok: false, error: "bad" };
    const n = Number(m[2]);
    let next;
    if (m[3]) next = lot.amount + (m[1] === "-" ? -1 : 1) * Math.round((lot.amount * n) / 100);
    else if (m[1]) next = lot.amount + (m[1] === "-" ? -n : n);
    else next = n;
    next = Math.max(0, round2(next));
    if (!validAmount(next)) return { ok: false, error: "bad" };
    const leaderBefore = this.leaderId();
    lot.amount = next;
    if (this.leaderId() !== leaderBefore && this.leaderId() !== null) this.bump("leader", now);
    this.changed();
    return { ok: true };
  }

  renameLot(id, name) {
    const lot = this.lot(id);
    const clean = cleanName(name);
    if (!lot) return { ok: false, error: "noLot" };
    if (!clean) return { ok: false, error: "noName" };
    lot.name = clean;
    lot.info = null;
    this.changed();
    return { ok: true, lot };
  }

  removeLot(id) {
    if (!this.lot(id)) return { ok: false, error: "noLot" };
    this.lots = this.lots.filter((l) => l.id !== id);
    this.changed();
    return { ok: true };
  }

  // The game/film card found for the lot's name (lib/auctionLotLookup.js); null removes it.
  // `forName` guards against a lookup that finished after the lot was renamed.
  setLotInfo(id, info, forName) {
    const lot = this.lot(id);
    if (!lot) return { ok: false, error: "noLot" };
    if (forName !== undefined && forName !== lot.name) return { ok: false, error: "stale" };
    lot.info = info || null;
    lot.infoOff = info === null && forName === undefined ? true : undefined;
    this.changed();
    return { ok: true };
  }

  // --- the end -------------------------------------------------------------------------------------

  setWinner(lotId, mode, now) {
    const lot = this.lot(lotId);
    if (!lot) return { ok: false, error: "noLot" };
    this.winner = { lotId: lot.id, name: lot.name, amount: lot.amount, mode: mode === "elimination" ? "elimination" : "plain", at: now };
    this.changed();
    return { ok: true, winner: this.winner };
  }

  // Ends the auction: returns what is worth keeping in the history and starts a clean one. Donations
  // still waiting stay - they were paid and nobody has placed them yet.
  finish(now) {
    const summary = {
      finishedAt: now,
      winner: this.winner,
      lots: this.lots.map((l) => ({ id: l.id, name: l.name, amount: l.amount, info: l.info ? { kind: l.info.kind, url: l.info.url } : null })),
      donations: this.donations.filter((d) => d.status !== "pending").length,
      total: round2(this.lots.reduce((s, l) => s + l.amount, 0)),
    };
    this.lots = [];
    this.donations = this.donations.filter((d) => d.status === "pending");
    this.nextLotId = 1;
    this.winner = null;
    this.timer = { running: false, endsAt: null, remainingMs: this.timerConfig.startMin * 60000 };
    this.changed();
    return { ok: true, summary };
  }
}

module.exports = { AuctionState, normalizeName, normalizeTimer, DEFAULT_TIMER, MAX_LOTS };
