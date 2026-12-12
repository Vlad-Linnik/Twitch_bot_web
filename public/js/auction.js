// The donation auction page (views/auction.ejs). The server owns the state (realtime/auctionManager.js,
// lib/auctionState.js) and sends it whole after every change; this script draws it and sends the
// streamer's clicks back as commands. The only things decided here are the wheel's outcome (crypto
// randomness over lib/wheelMath.js, like the movie wheel) and how things look.
//
// Viewers' text (donor names, messages) and lot names reach the DOM through textContent only.
(function () {
  "use strict";
  const root = document.querySelector("[data-auction]");
  const dataEl = document.getElementById("auction-data");
  if (!root || !dataEl) return;
  const DATA = JSON.parse(dataEl.textContent);
  const L = DATA.labels;
  const M = window.WheelMath;
  const Luck = window.AuctionLuck;
  const $ = (sel, el = root) => el.querySelector(sel);
  const $$ = (sel, el = root) => [...el.querySelectorAll(sel)];
  const fmt = (text, vars) => String(text || "").replace(/\{\{(\w+)\}\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m));
  const SYMBOLS = { RUB: "₽", UAH: "₴", USD: "$", EUR: "€", KZT: "₸", BYN: "Br" };
  const STORE = `auction:${DATA.channel}`;

  function money(n, currency = DATA.currency) {
    if (n === null || n === undefined || !Number.isFinite(Number(n))) return "—";
    const v = Number(n);
    const text = v.toLocaleString(DATA.locale === "ru" ? "ru-RU" : "en-US", { maximumFractionDigits: v % 1 ? 2 : 0 });
    return `${text} ${SYMBOLS[currency] || currency || ""}`.trim();
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function uniform() {
    const a = new Uint32Array(2);
    crypto.getRandomValues(a);
    return (a[0] * 2 ** 21 + (a[1] >>> 11)) / 2 ** 53;
  }

  function prefs() {
    try {
      return JSON.parse(localStorage.getItem(STORE) || "{}");
    } catch (_) {
      return {};
    }
  }
  function savePrefs(patch) {
    try {
      localStorage.setItem(STORE, JSON.stringify({ ...prefs(), ...patch }));
    } catch (_) {}
  }

  // --- the socket ----------------------------------------------------------------------------------

  let ws = null;
  let attempt = 0;
  let reqId = 0;
  const waiting = new Map();
  let S = null; // the last state
  let editing = null; // the lot being renamed in its row: { id, value, caret, selectAll } (renameBox)
  let view = { status: {}, receiving: false, platforms: [] };
  let clockOffset = 0;

  function connect() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws/auction?channel=${encodeURIComponent(DATA.channel)}`);
    ws.addEventListener("open", () => {
      attempt = 0;
      root.classList.remove("auction-offline");
    });
    ws.addEventListener("message", (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch (_) {
        return;
      }
      if (msg.type === "state") {
        S = msg.state;
        view = { status: msg.status || {}, receiving: msg.receiving, platforms: msg.platforms || [], autoAdd: msg.autoAdd };
        clockOffset = msg.serverNow - Date.now();
        render();
      } else if (msg.type === "reply") {
        const w = waiting.get(msg.req);
        if (w) {
          waiting.delete(msg.req);
          w(msg);
        }
        if (!msg.ok && msg.error && !["stale", "duplicate", "nothingToUndo"].includes(msg.error)) toast(fmt(L.donations.error, { error: msg.error }));
      } else if (msg.type === "rolled") {
        showLuck(msg);
      }
    });
    ws.addEventListener("close", (e) => {
      root.classList.add("auction-offline");
      for (const w of waiting.values()) w({ ok: false });
      waiting.clear();
      if (e.code === 4003) return;
      attempt++;
      setTimeout(connect, Math.min(1000 * 2 ** attempt, 15000));
    });
  }

  function send(type, payload = {}) {
    return new Promise((resolve) => {
      if (!ws || ws.readyState !== 1) return resolve({ ok: false });
      const req = ++reqId;
      waiting.set(req, resolve);
      ws.send(JSON.stringify({ type, req, ...payload }));
    });
  }

  let toastTimer = 0;
  // A short note at the bottom; `action` = { label, run } adds a button (e.g. "Undo"), `kind` "info"
  // draws it calm rather than as an error.
  function toast(text, { action = null, kind = "error", ms = 3500 } = {}) {
    let t = $(".auction-toast");
    if (!t) {
      t = el("div", "auction-toast");
      root.appendChild(t);
    }
    t.className = `auction-toast${kind === "info" ? " is-info" : ""}`;
    t.replaceChildren(el("span", null, text));
    if (action) {
      const b = el("button", "auction-toast-btn", action.label);
      b.type = "button";
      b.addEventListener("click", () => {
        t.hidden = true;
        action.run();
      });
      t.appendChild(b);
    }
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), ms);
  }

  // Marks every case-insensitive occurrence of `needles` ([{ text, color? }]) in `text`, building
  // the result from text nodes and <mark>s only. Longer needles win where two overlap.
  function marked(text, needles, cls = "auction-mark") {
    const frag = document.createDocumentFragment();
    const lower = String(text).toLowerCase().replace(/ё/g, "е");
    const hits = [];
    for (const n of needles) {
      const needle = String(n.text || "").toLowerCase().replace(/ё/g, "е").trim();
      if (needle.length < 2) continue;
      let from = 0;
      for (;;) {
        const i = lower.indexOf(needle, from);
        if (i < 0) break;
        hits.push({ start: i, end: i + needle.length, color: n.color });
        from = i + needle.length;
      }
    }
    hits.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
    let pos = 0;
    for (const h of hits) {
      if (h.start < pos) continue;
      if (h.start > pos) frag.appendChild(document.createTextNode(text.slice(pos, h.start)));
      const m = el("mark", cls, text.slice(h.start, h.end));
      if (h.color) m.style.setProperty("--mark", h.color);
      frag.appendChild(m);
      pos = h.end;
    }
    if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
    return frag;
  }

  // --- rendering -----------------------------------------------------------------------------------

  const lotsEl = $("[data-lots]");
  const lotSearch = $("[data-lot-search]");
  const donationsEl = $("[data-donations]");
  let donationTab = "pending";
  let doneQuery = "";

  function sortedLots() {
    return [...S.lots].sort((a, b) => b.amount - a.amount || a.id - b.id);
  }

  function lotColor(id) {
    return `hsl(${(id * 137.508) % 360} 62% 48%)`;
  }

  function render() {
    if (!S) return;
    const rulesEl = $("[data-rules]");
    if (window.AuctionRules && !window.AuctionRules.isEmpty(DATA.rules)) window.AuctionRules.render(DATA.rules, rulesEl);
    else rulesEl.textContent = L.rulesEmpty;
    const total = S.lots.reduce((s, l) => s + l.amount, 0);
    $("[data-lot-count]").textContent = fmt(L.lotsCount, { n: S.lots.length });
    $("[data-total]").textContent = fmt(L.total, { sum: money(total) });
    $("[data-currency]").textContent = SYMBOLS[DATA.currency] || DATA.currency;
    renderLots(total);
    renderDonations();
    renderReceiving();
    renderAutoAdd();
    renderTimer();
    if (currentTab === "wheel") renderWheel();
  }

  function duration(min) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    return h ? `${h}${L.card.h} ${String(m).padStart(2, "0")}${L.card.m}` : `${m}${L.card.m}`;
  }

  // A game's chip shows the "main story" time (IGDB's hastily - the number closest to what
  // HowLongToBeat calls main); the popover has all three.
  function playChip(info) {
    const p = info.playMin;
    return p ? p.hastily || p.normally || p.completely : null;
  }

  function cardChips(info) {
    const chips = el("span", "auction-chips");
    if (info.rating) chips.appendChild(el("span", "auction-chip auction-chip-score", `★ ${info.rating.value}`));
    const time = info.runtimeMin || playChip(info);
    if (time) chips.appendChild(el("span", "auction-chip", `⏱ ${duration(time)}`));
    return chips.childNodes.length ? chips : null;
  }

  function renderLots(total) {
    const q = (lotSearch.value || "").trim().toLowerCase();
    const list = sortedLots();
    $("[data-lots-empty]").hidden = list.length > 0;
    lotsEl.replaceChildren();
    list.forEach((lot, i) => {
      const share = total > 0 ? lot.amount / total : 0;
      const li = el("li", "auction-lot");
      li.dataset.id = lot.id;
      li.dataset.name = lot.name;
      dropTarget(li, (donationId) => placeInto(donationId, lot.id));
      if (S.leaderId === lot.id) li.classList.add("is-leader");
      const fill = el("div", "auction-lot-fill");
      fill.style.width = `${share * 100}%`;
      fill.style.background = lotColor(lot.id);
      li.appendChild(fill);

      li.appendChild(el("span", "auction-lot-rank", String(i + 1)));
      li.appendChild(el("span", "auction-lot-id", `#${lot.id}`));

      const nameBox = el("div", "auction-lot-name");
      if (lot.info) {
        const icon = el("span", "auction-kind", lot.info.kind === "game" ? "🎮" : "🎬");
        icon.title = L.kind[lot.info.kind] || "";
        nameBox.appendChild(icon);
        if (lot.info.posterUrl) {
          const img = el("img", "auction-thumb");
          img.src = lot.info.posterUrl;
          img.alt = "";
          img.loading = "lazy";
          img.referrerPolicy = "no-referrer";
          img.addEventListener("error", () => {
            if (lot.info.posterFallbackUrl && img.src !== lot.info.posterFallbackUrl) img.src = lot.info.posterFallbackUrl;
            else img.remove();
          });
          img.addEventListener("mouseenter", () => showCard(lot, img));
          img.addEventListener("mouseleave", hideCard);
          nameBox.appendChild(img);
        }
      }
      if (editing && editing.id === lot.id) {
        nameBox.appendChild(renameBox(lot));
      } else {
        const name = el("span", "auction-lot-title", lot.name);
        name.dataset.title = "";
        name.title = L.lots.rename;
        name.tabIndex = 0;
        name.setAttribute("role", "button");
        name.addEventListener("click", () => renameLot(lot));
        name.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === "F2") {
            e.preventDefault();
            renameLot(lot);
          }
        });
        nameBox.appendChild(name);
      }
      if (lot.info && lot.info.year) nameBox.appendChild(el("span", "auction-lot-year", `(${lot.info.year})`));
      if (lot.info) {
        const chips = cardChips(lot.info);
        if (chips) nameBox.appendChild(chips);
        if (lot.info.url) {
          const a = el("a", "auction-icon-btn", "↗");
          a.href = lot.info.url;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.title = L.card.open;
          nameBox.appendChild(a);
        }
      }
      const pick = el("button", "auction-icon-btn", "⇄");
      pick.type = "button";
      pick.title = L.lots.cardPick;
      pick.addEventListener("click", () => pickCard(lot));
      nameBox.appendChild(pick);
      li.appendChild(nameBox);

      if (lot.luckGain > 0) li.appendChild(el("span", "auction-luck-badge", `🎲 +${money(lot.luckGain)}`));
      li.appendChild(el("span", "auction-lot-amount", money(lot.amount)));

      const adj = el("input", "auction-input auction-adjust");
      adj.placeholder = `± ${SYMBOLS[DATA.currency] || ""}`;
      adj.title = L.lots.adjustHint;
      adj.inputMode = "decimal";
      adj.addEventListener("keydown", async (e) => {
        if (e.key === "Enter" && adj.value.trim()) {
          const r = await send("lot.adjust", { id: lot.id, expr: adj.value.trim() });
          if (r.ok) adj.value = "";
        } else if (e.key === "Escape") adj.value = "";
      });
      li.appendChild(adj);

      const del = el("button", "auction-icon-btn auction-lot-remove", "✕");
      del.type = "button";
      del.title = L.lots.remove;
      del.addEventListener("click", async () => {
        const r = await send("lot.remove", { id: lot.id });
        if (r.ok) toast(fmt(L.lots.removed, { name: lot.name }), { kind: "info", ms: 7000, action: { label: L.undo.button, run: undo } });
      });
      li.appendChild(del);
      li.appendChild(el("span", "auction-lot-share", `${(share * 100).toFixed(1)}%`));
      lotsEl.appendChild(li);
    });
    applySearch(false);
  }

  // The lot search: rows that do not match fold away, the letters that matched are marked, and a
  // row that comes into the result flashes. It works on the rows already drawn, so the folding
  // animates instead of the list being rebuilt.
  let lastQuery = "";
  function applySearch(animate = true) {
    const q = (lotSearch.value || "").trim().toLowerCase().replace(/ё/g, "е");
    const words = q.split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const li of lotsEl.children) {
      const name = li.dataset.name || "";
      const low = name.toLowerCase().replace(/ё/g, "е");
      const byId = /^#\d+$/.test(q) && `#${li.dataset.id}` === q;
      const hit = !q || byId || words.every((w) => low.includes(w));
      const wasHidden = li.classList.contains("is-filtered");
      li.classList.toggle("is-filtered", !hit);
      if (hit) shown++;
      const title = li.querySelector("[data-title]");
      if (title) title.replaceChildren(q && hit && !byId ? marked(name, words.map((w) => ({ text: w })), "auction-mark is-search") : document.createTextNode(name));
      if (animate && hit && q && (wasHidden || q !== lastQuery)) {
        li.classList.remove("is-found");
        void li.offsetWidth;
        li.classList.add("is-found");
      }
    }
    lastQuery = q;
    $("[data-lots-empty]").hidden = Boolean(S && S.lots.length);
    $("[data-lots-none]").hidden = !(S && S.lots.length && q && !shown);
  }

  // --- drag and drop: a waiting donation onto a lot, or onto the list's free space for a new lot --
  const DRAG_TYPE = "text/x-auction-donation";
  let draggingId = null;
  function dropTarget(elm, onDrop) {
    elm.addEventListener("dragover", (e) => {
      if (draggingId === null) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      elm.classList.add("is-drop");
    });
    elm.addEventListener("dragleave", () => elm.classList.remove("is-drop"));
    elm.addEventListener("drop", (e) => {
      if (draggingId === null) return;
      e.preventDefault();
      e.stopPropagation();
      elm.classList.remove("is-drop");
      onDrop(draggingId);
    });
  }

  // Puts a waiting donation into a lot the streamer chose. If the guess had not named that lot, the
  // page asks which word gave it away - the next donation with that word is then guessed right.
  async function placeInto(donationId, lotId) {
    const d = S.pending.find((x) => x.id === donationId);
    const r = await send("donation.assign", { id: donationId, lotId });
    if (!r.ok || !d || d.suggest === lotId) return;
    if (prefs().noLearnAsk) return;
    const lot = S.lots.find((l) => l.id === lotId);
    if (lot) askWhy(d, lot);
  }

  async function askWhy(d, lot) {
    const text = (d.rest !== undefined ? d.rest : d.message) || "";
    const words = [...new Set(text.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2))].slice(0, 40);
    if (!words.length) return;
    const picked = [];
    let input;
    let never = false;
    const result = await openDialog({
      title: fmt(L.learn.title, { name: lot.name }),
      ok: L.learn.save,
      note: L.learn.note,
      build: (body) => {
        body.appendChild(el("p", "text-sm text-neutral-400", L.learn.hint));
        const chips = el("div", "flex flex-wrap gap-1.5");
        for (const w of words) {
          const b = el("button", "auction-word", w);
          b.type = "button";
          b.addEventListener("click", () => {
            const i = picked.indexOf(w);
            if (i >= 0) picked.splice(i, 1);
            else picked.push(w);
            b.classList.toggle("is-on", i < 0);
            input.value = picked.join(" ");
          });
          chips.appendChild(b);
        }
        input = el("input", "auction-input w-full");
        input.placeholder = L.learn.placeholder;
        const row = el("div", "flex justify-between gap-2 pt-1");
        const later = el("button", "auction-btn auction-btn-ghost", L.learn.later);
        later.type = "button";
        later.addEventListener("click", () => dialog.close("cancel"));
        const stop = el("button", "auction-btn auction-btn-ghost", L.learn.never);
        stop.type = "button";
        stop.addEventListener("click", () => {
          never = true;
          dialog.close("cancel");
        });
        row.append(later, stop);
        body.append(chips, input, row);
      },
    });
    if (never) {
      savePrefs({ noLearnAsk: true });
      toast(L.learn.neverDone, { kind: "info" });
      return;
    }
    const term = (input && input.value.trim()) || "";
    if (result === "ok" && term) send("lot.alias", { lotId: lot.id, term });
  }

  // Renaming happens in the row itself. The lots are redrawn on every state update, so the draft
  // (text and caret) lives here and the redraw puts the field back with it, focused.

  function renameLot(lot) {
    editing = { id: lot.id, value: lot.name, caret: lot.name.length, selectAll: true };
    render();
  }

  function renameBox(lot) {
    const input = el("input", "auction-input auction-lot-rename");
    input.value = editing.value;
    input.maxLength = 120;
    input.setAttribute("aria-label", L.lots.rename);
    const draft = editing;
    let done = false;
    const finish = (save) => {
      if (done || editing !== draft) return;
      done = true;
      editing = null;
      const name = input.value.trim();
      if (save && name && name !== lot.name) send("lot.rename", { id: lot.id, name });
      render();
    };
    input.addEventListener("input", () => {
      draft.value = input.value;
      draft.caret = input.selectionStart;
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      }
    });
    // A redraw removes this field from the page, and that blur is not the streamer leaving it.
    input.addEventListener("blur", () => setTimeout(() => input.isConnected && finish(true), 0));
    // The row is in the page by the time this runs: renderLots appends it synchronously.
    queueMicrotask(() => {
      if (!input.isConnected) return;
      input.focus();
      if (draft.selectAll) {
        input.select();
        draft.selectAll = false;
      } else input.setSelectionRange(draft.caret, draft.caret);
    });
    return input;
  }

  // The card popover beside a lot's cover.
  const pop = $("[data-card-pop]");
  function showCard(lot, anchor) {
    const info = lot.info;
    if (!info) return;
    pop.replaceChildren();
    if (info.posterUrl) {
      const img = el("img");
      img.src = info.posterUrl;
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      pop.appendChild(img);
    }
    const body = el("div", "auction-card-body");
    body.appendChild(el("div", "auction-label text-violet-300", L.kind[info.kind] || ""));
    const title = el("div", "auction-card-title", info.title);
    if (info.year) title.appendChild(el("span", "text-neutral-500 font-normal", ` (${info.year})`));
    body.appendChild(title);
    const stats = el("div", "auction-card-stats");
    const stat = (label, value) => {
      const box = el("div", "auction-card-stat");
      box.append(el("span", null, label), el("b", null, value));
      stats.appendChild(box);
    };
    const sourceName = { metacritic: "Metacritic", tmdb: "TMDB", igdb: "IGDB" }[info.rating && info.rating.source] || "";
    if (info.rating) stat(`${L.card.score} · ${sourceName}`, String(info.rating.value));
    if (info.runtimeMin) stat(L.card.runtime, duration(info.runtimeMin));
    if (info.playMin) {
      if (info.playMin.hastily) stat(L.card.playMain, duration(info.playMin.hastily));
      if (info.playMin.normally) stat(L.card.playNormal, duration(info.playMin.normally));
      if (info.playMin.completely) stat(L.card.playFull, duration(info.playMin.completely));
    }
    if (info.episodes) stat(L.card.episodes, String(info.episodes));
    if (stats.childNodes.length) body.appendChild(stats);
    if (info.genres && info.genres.length) body.appendChild(el("div", "text-xs text-neutral-400", info.genres.join(" · ")));
    if (info.overview) body.appendChild(el("p", "text-xs text-neutral-300 leading-snug", info.overview));
    pop.appendChild(body);
    const r = anchor.getBoundingClientRect();
    pop.hidden = false;
    const top = Math.min(window.innerHeight - pop.offsetHeight - 8, Math.max(8, r.top - 20));
    pop.style.top = `${top}px`;
    pop.style.left = `${Math.min(window.innerWidth - pop.offsetWidth - 8, r.right + 12)}px`;
  }
  function hideCard() {
    pop.hidden = true;
  }

  // --- dialogs -------------------------------------------------------------------------------------

  const dialog = $("[data-dialog]");
  function openDialog({ title, ok, build, note = "" }) {
    $("[data-dialog-title]", dialog).textContent = title;
    $("[data-dialog-ok]", dialog).textContent = ok || "OK";
    $("[data-dialog-ok]", dialog).hidden = !ok;
    $("[data-dialog-note]", dialog).textContent = note;
    const body = $("[data-dialog-body]", dialog);
    body.replaceChildren();
    build(body);
    return new Promise((resolve) => {
      dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true });
      dialog.returnValue = "";
      dialog.showModal();
    });
  }

  function lotButtons(body, onPick) {
    const filter = el("input", "auction-input w-full");
    filter.placeholder = L.lots.search;
    body.appendChild(filter);
    const list = el("div", "space-y-1");
    body.appendChild(list);
    const draw = () => {
      list.replaceChildren();
      const q = filter.value.trim().toLowerCase();
      for (const lot of sortedLots()) {
        if (q && !lot.name.toLowerCase().includes(q)) continue;
        const b = el("button", "auction-pick");
        b.type = "button";
        b.append(el("span", "text-neutral-500 mr-2", `#${lot.id}`), el("span", null, lot.name), el("span", "ml-auto text-neutral-400", money(lot.amount)));
        b.addEventListener("click", () => onPick(lot));
        list.appendChild(b);
      }
    };
    filter.addEventListener("input", draw);
    draw();
    setTimeout(() => filter.focus(), 30);
  }

  async function chooseLot(d) {
    let picked = null;
    await openDialog({
      title: L.donations.chooseLot,
      build: (body) =>
        lotButtons(body, (lot) => {
          picked = lot;
          dialog.close("ok");
        }),
    });
    if (picked) placeInto(d.id, picked.id);
  }

  async function splitDonation(d) {
    const total = effective(d);
    const inputs = [];
    let leftEl;
    const result = await openDialog({
      title: L.donations.splitTitle,
      ok: L.donations.splitApply,
      build: (body) => {
        for (const lot of sortedLots()) {
          const row = el("label", "flex items-center gap-2 text-sm");
          const input = el("input", "auction-input w-28");
          input.inputMode = "decimal";
          input.placeholder = "0";
          input.dataset.lot = lot.id;
          input.addEventListener("input", update);
          row.append(input, el("span", "text-neutral-500", `#${lot.id}`), el("span", "truncate", lot.name));
          body.appendChild(row);
          inputs.push(input);
        }
        leftEl = el("p", "text-sm text-amber-300");
        body.appendChild(leftEl);
        update();
      },
    });
    function update() {
      const used = inputs.reduce((s, i) => s + (Number(i.value.replace(",", ".")) || 0), 0);
      leftEl.textContent = fmt(L.donations.splitLeft, { sum: money(Math.round((total - used) * 100) / 100) });
    }
    if (result !== "ok") return;
    const parts = inputs
      .map((i) => ({ lotId: Number(i.dataset.lot), value: Number(i.value.replace(",", ".")) || 0 }))
      .filter((p) => p.value > 0);
    if (parts.length) send("donation.split", { id: d.id, parts });
  }

  async function pickCard(lot) {
    let picked;
    const query = { value: lot.name };
    await openDialog({
      title: L.lots.cardPick,
      build: (body) => {
        const input = el("input", "auction-input w-full");
        input.value = lot.name;
        const list = el("div", "space-y-1");
        const none = el("button", "auction-pick text-red-300", L.lots.cardNone);
        none.type = "button";
        none.addEventListener("click", () => {
          picked = null;
          dialog.close("ok");
        });
        body.append(input, list, none);
        let timer = 0;
        const load = async () => {
          list.replaceChildren(el("p", "text-sm text-neutral-500", L.lots.cardSearching));
          const r = await send("lot.candidates", { id: lot.id, query: input.value.trim() });
          list.replaceChildren();
          const items = (r && r.candidates) || [];
          if (!items.length) list.appendChild(el("p", "text-sm text-neutral-500", L.lots.cardNothing));
          for (const c of items) {
            const b = el("button", "auction-pick");
            b.type = "button";
            if (c.previewUrl) {
              const img = el("img", "w-8 h-10 object-cover rounded mr-2");
              img.src = c.previewUrl;
              img.alt = "";
              img.referrerPolicy = "no-referrer";
              b.appendChild(img);
            }
            b.append(el("span", "mr-2", c.kind === "game" ? "🎮" : "🎬"), el("span", null, c.title), el("span", "ml-auto text-neutral-500", c.year ? String(c.year) : ""));
            b.addEventListener("click", () => {
              picked = c.ref;
              dialog.close("ok");
            });
            list.appendChild(b);
          }
        };
        input.addEventListener("input", () => {
          clearTimeout(timer);
          timer = setTimeout(load, 450);
        });
        query.value = input.value;
        load();
      },
    });
    if (picked !== undefined) send("lot.card", { id: lot.id, ref: picked });
  }

  // --- donations -----------------------------------------------------------------------------------

  function effective(d) {
    if (d.value === null || d.value === undefined) return null;
    return d.roll ? d.roll.after : d.value;
  }

  // What to mark in a waiting donation's text: every lot's name and every taught word, each in its
  // lot's colour - the likely lots, visible before anything is pressed.
  function lotNeedles() {
    const out = S.lots.map((l) => ({ text: l.name, color: lotColor(l.id) }));
    for (const a of S.aliases || []) out.push({ text: a.term, color: lotColor(a.lotId) });
    return out;
  }

  function donationCard(d, pending) {
    const card = el("article", "auction-donation");
    if (pending && d.value !== null) {
      card.draggable = true;
      card.addEventListener("dragstart", (e) => {
        draggingId = d.id;
        e.dataTransfer.setData(DRAG_TYPE, String(d.id));
        e.dataTransfer.effectAllowed = "move";
        card.classList.add("is-dragging");
        lotsEl.classList.add("is-drag-on");
      });
      card.addEventListener("dragend", () => {
        draggingId = null;
        card.classList.remove("is-dragging");
        lotsEl.classList.remove("is-drag-on");
        $$(".is-drop").forEach((x) => x.classList.remove("is-drop"));
      });
    }
    if (pending && d.suggest) {
      const hint = (on) => {
        const row = lotsEl.querySelector(`[data-id="${d.suggest}"]`);
        if (row) row.classList.toggle("is-hinted", on);
      };
      card.addEventListener("mouseenter", () => hint(true));
      card.addEventListener("mouseleave", () => hint(false));
    }
    if (d.lucky) card.classList.add("is-lucky");
    if (d.status === "burned") card.classList.add("is-burned");
    const head = el("div", "flex items-center gap-2");
    const donor = el("b", "truncate text-neutral-100");
    const donorName = d.donor || (d.manual ? L.donations.manual : "—");
    if (!pending && doneQuery) donor.appendChild(marked(donorName, [{ text: doneQuery }], "auction-mark is-search"));
    else donor.textContent = donorName;
    head.appendChild(donor);
    if (d.lucky || d.roll) head.appendChild(el("span", "auction-chip auction-chip-luck", d.roll ? `🎲 ×${d.roll.m}` : "🎲"));
    if (d.test) head.appendChild(el("span", "auction-chip", L.donations.test));
    if (d.platform !== "manual") head.appendChild(el("span", "auction-chip auction-chip-platform", d.platform));
    const sum = el("span", "ml-auto whitespace-nowrap font-semibold text-emerald-400");
    if (d.roll && d.roll.m !== 1) {
      sum.append(el("s", "text-neutral-500 font-normal mr-1", money(d.roll.before)), el("span", d.roll.m === 0 ? "text-red-400" : "text-amber-300", money(d.roll.after)));
    } else sum.textContent = money(effective(d));
    head.appendChild(sum);
    if (pending) {
      const x = el("button", "auction-icon-btn", "✕");
      x.type = "button";
      x.title = L.donations.dismiss;
      x.addEventListener("click", () => send("donation.dismiss", { id: d.id }));
      head.appendChild(x);
    }
    card.appendChild(head);
    if (d.original && d.original.currency && d.original.currency !== DATA.currency) {
      card.appendChild(el("div", "text-[11px] text-neutral-500", money(d.original.value, d.original.currency)));
    }
    if (d.message) {
      const p = el("p", "auction-donation-text");
      if (pending) p.appendChild(marked(d.message, lotNeedles()));
      else if (doneQuery) p.appendChild(marked(d.message, [{ text: doneQuery }], "auction-mark is-search"));
      else p.textContent = d.message;
      card.appendChild(p);
    }

    if (pending) {
      if (d.value === null) {
        const row = el("div", "flex gap-2 items-center");
        row.appendChild(el("span", "text-xs text-amber-300", fmt(L.donations.noValue, { currency: d.original ? d.original.currency : "?" })));
        const input = el("input", "auction-input w-24");
        input.placeholder = L.donations.setValue;
        input.inputMode = "decimal";
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") send("donation.setValue", { id: d.id, value: input.value });
        });
        row.appendChild(input);
        card.appendChild(row);
        return card;
      }
      const actions = el("div", "auction-donation-actions");
      // The roll is offered on every waiting donation: prominently where the donor asked for luck,
      // quietly elsewhere.
      if (!d.roll && DATA.luckEnabled) {
        const roll = el("button", `auction-btn ${d.lucky ? "auction-btn-luck" : "auction-btn-ghost auction-btn-quiet"} col-span-3`, `🎲 ${L.donations.roll}`);
        roll.type = "button";
        roll.addEventListener("click", async () => {
          roll.disabled = true;
          const r = await send("donation.roll", { id: d.id });
          if (!r.ok) roll.disabled = false;
        });
        actions.appendChild(roll);
      }
      const newLot = el("button", "auction-btn auction-btn-ghost col-span-3", L.donations.newLot);
      newLot.type = "button";
      newLot.addEventListener("click", () => send("donation.newLot", { id: d.id }));
      actions.appendChild(newLot);
      const suggested = d.suggest ? S.lots.find((l) => l.id === d.suggest) : null;
      if (suggested) {
        const into = el("button", "auction-btn auction-btn-suggest col-span-3");
        into.type = "button";
        into.append(el("span", "truncate", fmt(L.donations.into, { name: suggested.name })), el("span", "ml-auto text-xs opacity-70", `#${suggested.id}`));
        into.addEventListener("click", () => send("donation.assign", { id: d.id, lotId: suggested.id }));
        actions.appendChild(into);
      }
      const add = el("button", "auction-btn auction-btn-ghost", L.donations.addTo);
      add.type = "button";
      add.disabled = !S.lots.length;
      add.addEventListener("click", () => chooseLot(d));
      const split = el("button", "auction-btn auction-btn-ghost", L.donations.split);
      split.type = "button";
      split.disabled = S.lots.length < 2;
      split.addEventListener("click", () => splitDonation(d));
      const random = el("button", "auction-btn auction-btn-ghost", L.donations.random);
      random.type = "button";
      random.disabled = !S.lots.length;
      random.addEventListener("click", () => send("donation.random", { id: d.id }));
      actions.append(add, split, random);
      card.appendChild(actions);
    } else {
      const foot = el("div", "flex items-center gap-2 text-[11px] text-neutral-500");
      const where = d.status === "burned" ? L.donations.burned : d.status === "dismissed" ? L.donations.dismissed : d.assignments.map((a) => {
        const lot = S.lots.find((l) => l.id === a.lotId);
        return `→ ${lot ? lot.name : `#${a.lotId}`}`;
      }).join(", ");
      foot.appendChild(el("span", "truncate", where));
      foot.appendChild(el("span", "ml-auto", new Date(d.doneAt || d.at).toLocaleTimeString(DATA.locale === "ru" ? "ru-RU" : "en-US", { hour: "2-digit", minute: "2-digit" })));
      if (d.status !== "burned") {
        const undo = el("button", "auction-icon-btn", "↶");
        undo.type = "button";
        undo.title = L.donations.undo;
        undo.addEventListener("click", () => send("donation.undo", { id: d.id }));
        foot.appendChild(undo);
      }
      card.appendChild(foot);
    }
    return card;
  }

  function renderDonations() {
    $("[data-pending-count]").textContent = S.pending.length ? `(${S.pending.length})` : "";
    $$("[data-dtab]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.dtab === donationTab)));
    $("[data-done-search]").hidden = donationTab !== "done";
    donationsEl.replaceChildren();
    if (donationTab === "pending") {
      if (!S.pending.length) {
        const empty = el("div", "text-center py-10 text-sm text-neutral-500");
        empty.appendChild(el("p", "font-semibold text-neutral-400", L.donations.empty));
        if (!view.receiving) empty.appendChild(el("p", "mt-1", L.donations.emptyOff));
        donationsEl.appendChild(empty);
      }
      for (const d of S.pending) donationsEl.appendChild(donationCard(d, true));
    } else {
      const q = doneQuery.toLowerCase();
      for (const d of S.done) {
        if (q) {
          const lots = d.assignments.map((a) => (S.lots.find((l) => l.id === a.lotId) || {}).name || "").join(" ");
          if (![d.donor, d.message, lots].join(" ").toLowerCase().includes(q)) continue;
        }
        donationsEl.appendChild(donationCard(d, false));
      }
    }
  }

  const AUTO_MODES = ["off", "add", "ask"];
  function renderAutoAdd() {
    const mode = AUTO_MODES.includes(view.autoAdd) ? view.autoAdd : "off";
    $("[data-auto-add-label]").textContent = L.autoAdd[mode].title;
    const menu = $("[data-auto-add-menu]");
    menu.replaceChildren();
    for (const m of AUTO_MODES) {
      const b = el("button", `auction-menu-item${m === mode ? " is-on" : ""}`);
      b.type = "button";
      b.setAttribute("role", "menuitemradio");
      b.setAttribute("aria-checked", String(m === mode));
      b.append(el("b", null, `${m === mode ? "✓ " : ""}${L.autoAdd[m].title}`), el("span", null, L.autoAdd[m].hint));
      b.addEventListener("click", () => {
        menu.hidden = true;
        if (m !== mode) send("autoAdd", { mode: m });
      });
      menu.appendChild(b);
    }
  }
  $("[data-auto-add]").addEventListener("click", (e) => {
    const menu = $("[data-auto-add-menu]");
    menu.hidden = !menu.hidden;
    e.stopPropagation();
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest("[data-auto-add-menu]")) $("[data-auto-add-menu]").hidden = true;
  });

  function renderReceiving() {
    const b = $("[data-receiving]");
    b.textContent = view.receiving ? `⏸ ${L.donations.receiveOff}` : `▶ ${L.donations.receiveOn}`;
    b.className = `auction-btn flex-1 ${view.receiving ? "auction-btn-ghost" : "auction-btn-primary"}`;
    const ul = $("[data-platforms]");
    ul.replaceChildren();
    if (!view.platforms.length) {
      ul.appendChild(el("li", "text-amber-300", L.donations.noPlatforms));
      return;
    }
    for (const p of view.platforms) {
      const st = view.status[p];
      const ok = st && st.connected;
      const li = el("li", `auction-chip ${!view.receiving ? "" : ok ? "auction-chip-ok" : "auction-chip-warn"}`, `${p}: ${!view.receiving ? L.status.off : ok ? L.status.connected : L.status.disconnected}`);
      if (st && st.error) li.title = st.error;
      ul.appendChild(li);
    }
  }

  // --- timer ---------------------------------------------------------------------------------------

  const timerEl = $("[data-timer]");
  function remaining() {
    if (!S) return 0;
    const t = S.timer;
    if (t.running && t.endsAt) return Math.max(0, t.endsAt - (Date.now() + clockOffset));
    return t.remainingMs || 0;
  }
  function renderTimer() {
    if (!S) return;
    const ms = remaining();
    const total = Math.ceil(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    timerEl.textContent = `${h ? `${h}:` : ""}${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    timerEl.classList.toggle("is-low", S.timer.running && ms < 60000);
    timerEl.classList.toggle("is-over", S.timer.running && ms === 0);
    $("[data-timer-toggle]").textContent = S.timer.running ? L.timer.pause : L.timer.start;
  }
  setInterval(renderTimer, 250);

  // --- the wheel -----------------------------------------------------------------------------------

  let currentTab = "lots";
  let wheel = null;
  let wheelMode = prefs().wheelMode || (DATA.wheel && DATA.wheel.mode) || "plain";
  let spinning = false;
  let eliminated = new Set();
  // Lots left off the wheel by hand (their ids), and the auto-spin switch - this browser's choices.
  let excluded = new Set(prefs().excluded || []);
  const autoInput = $("[data-wheel-auto]");
  autoInput.checked = prefs().autoSpin !== false;
  autoInput.addEventListener("change", () => savePrefs({ autoSpin: autoInput.checked }));
  // Surprises: the chance (%, the auction's settings) that a spin ends with a jerk over a sector edge
  // (public/js/auction-wheel.js). The winner is picked before the spin, so this is the show, not the odds.
  const surpriseChance = DATA.wheel && Number.isFinite(DATA.wheel.surprise) ? DATA.wheel.surprise : 30;
  const surprise = () => uniform() * 100 < surpriseChance;

  // The emote in the wheel's centre (turning with it), picked from the channel's sets. Until the
  // streamer picks one (or picks none - stored as null), it is one of the channel's most used
  // emotes, chosen by the server for this page load.
  const savedEmote = prefs().emote;
  let emote = savedEmote && typeof savedEmote.url === "string" ? savedEmote : savedEmote === null ? null : DATA.defaultEmote || null;
  let emoteList = null;
  const emotePanel = $("[data-emote-panel]");
  const emoteGrid = $("[data-emote-grid]");
  const emoteSearch = $("[data-emote-search]");
  const emoteNote = $("[data-emote-note]");
  function showEmote() {
    const hubImg = $("[data-wheel-emote]");
    const preview = $("[data-emote-preview]");
    hubImg.hidden = preview.hidden = !emote;
    if (emote) {
      hubImg.src = emote.url;
      preview.src = emote.url;
      preview.alt = emote.name;
    }
  }
  function setEmote(e) {
    emote = e;
    savePrefs({ emote: e });
    showEmote();
    renderEmotes();
  }
  function renderEmotes() {
    emoteGrid.replaceChildren();
    if (!emoteList) return;
    const q = emoteSearch.value.trim().toLowerCase();
    const found = (q ? emoteList.filter((e) => e.name.toLowerCase().includes(q)) : emoteList).slice(0, 240);
    emoteNote.hidden = found.length > 0;
    emoteNote.textContent = L.wheel.emoteEmpty;
    for (const e of found) {
      const b = el("button", `auction-emote${emote && emote.url === e.url ? " is-on" : ""}`);
      b.type = "button";
      b.title = e.name;
      const img = el("img", "w-full h-full object-contain");
      img.src = e.url;
      img.alt = e.name;
      img.loading = "lazy";
      b.appendChild(img);
      b.addEventListener("click", () => setEmote({ name: e.name, url: e.url }));
      emoteGrid.appendChild(b);
    }
  }
  $("[data-emote-toggle]").addEventListener("click", async (ev) => {
    const open = emotePanel.hidden;
    emotePanel.hidden = !open;
    ev.currentTarget.setAttribute("aria-expanded", String(open));
    if (!open) return;
    emoteSearch.focus();
    if (emoteList) return renderEmotes();
    emoteNote.hidden = false;
    emoteNote.textContent = L.wheel.emoteLoading;
    try {
      const res = await fetch(`/${encodeURIComponent(DATA.channel)}/auction/emotes.json`, { headers: { accept: "application/json" } });
      const body = await res.json();
      emoteList = body.ok ? body.emotes : [];
      renderEmotes();
    } catch (_) {
      emoteNote.textContent = L.wheel.emoteFailed;
    }
  });
  emoteSearch.addEventListener("input", renderEmotes);
  $("[data-emote-none]").addEventListener("click", () => setEmote(null));
  document.addEventListener("click", (e) => {
    if (!emotePanel.hidden && !e.target.closest("[data-emote-panel], [data-emote-toggle]")) {
      emotePanel.hidden = true;
      $("[data-emote-toggle]").setAttribute("aria-expanded", "false");
    }
  });
  showEmote();
  // A server that has just started has not loaded the emote sets yet, and the page came without a
  // popular emote: ask once more a little later.
  if (!emote && savedEmote === undefined && !DATA.defaultEmote) {
    setTimeout(async () => {
      try {
        const body = await fetch(`/${encodeURIComponent(DATA.channel)}/auction/emotes.json`, { headers: { accept: "application/json" } }).then((r) => r.json());
        if (body.ok) emoteList = body.emotes;
        if (body.popular && !emote && prefs().emote === undefined) {
          emote = body.popular;
          showEmote();
        }
      } catch (_) {}
    }, 3000);
  }

  const durationInput = $("[data-wheel-duration]");
  durationInput.value = prefs().wheelDuration || (DATA.wheel && DATA.wheel.durationSec) || 20;
  durationInput.addEventListener("change", () => savePrefs({ wheelDuration: Number(durationInput.value) || 20 }));

  function wheelLots() {
    return sortedLots().filter((l) => l.amount > 0 && !eliminated.has(l.id) && !excluded.has(l.id));
  }

  function setExcluded(next) {
    excluded = next;
    savePrefs({ excluded: [...excluded] });
    eliminated = new Set();
    wheelOverlay(null);
    if (wheel) wheel.celebrate(null);
    renderWheel();
  }

  function renderWheel() {
    if (!S) return;
    if (!wheel) wheel = window.AuctionWheel.create($("[data-wheel-canvas]"), { pointer: $("[data-wheel-pointer]"), hub: $("[data-wheel-hub]") });
    $$("[data-wheel-mode]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.wheelMode === wheelMode)));
    $("[data-wheel-auto-wrap]").hidden = wheelMode !== "elimination";
    const lots = wheelLots();
    $("[data-wheel-empty]").hidden = lots.length > 0;
    if (!spinning) {
      const sectors = M.sectorsFor(wheelMode, lots.map((l) => l.amount));
      wheel.setOptions(lots.map((l, i) => ({ id: l.id, label: l.name, sub: money(l.amount), weight: lots.length === 1 ? 1 : sectors[i], color: lotColor(l.id), image: l.info && l.info.posterUrl })));
    }
    const chances = M.winChances(lots.map((l) => l.amount));
    const list = $("[data-wheel-list]");
    list.replaceChildren();
    sortedLots().filter((l) => l.amount > 0).forEach((l) => {
      const out = eliminated.has(l.id);
      const off = excluded.has(l.id);
      const li = el("li", `flex items-center gap-2 rounded px-2 py-1 ${out ? "opacity-35 line-through" : off ? "opacity-45" : ""}`);
      const box = el("input", "accent-amber-500 shrink-0");
      box.type = "checkbox";
      box.checked = !off;
      box.disabled = spinning;
      box.addEventListener("change", () => {
        const next = new Set(excluded);
        if (box.checked) next.delete(l.id);
        else next.add(l.id);
        setExcluded(next);
      });
      const dot = el("span", "w-2.5 h-2.5 rounded-full shrink-0");
      dot.style.background = lotColor(l.id);
      const idx = lots.findIndex((x) => x.id === l.id);
      li.append(box, dot, el("span", "text-neutral-500 text-xs", `#${l.id}`), el("span", "truncate flex-1", l.name), el("span", "text-neutral-400 tabular-nums", out || off ? "—" : `${((chances[idx] || 0) * 100).toFixed(1)}%`));
      list.appendChild(li);
    });
  }

  function wheelOverlay(kind, text) {
    const o = $("[data-wheel-overlay]");
    o.replaceChildren();
    if (!kind) return;
    const box = el("div", `auction-wheel-banner is-${kind}`);
    if (kind === "left") box.append(el("b", null, text));
    else box.append(el("span", "auction-label", kind === "winner" ? L.wheel.winner : L.wheel.out), el("b", null, text));
    o.appendChild(box);
  }

  async function spin() {
    if (spinning) return;
    let lots = wheelLots();
    if (!lots.length) return;
    spinning = true;
    $("[data-wheel-spin]").disabled = true;
    wheelOverlay(null);
    const seconds = Math.min(300, Math.max(3, Number(durationInput.value) || 20));
    try {
      if (wheelMode === "plain" || lots.length === 1) {
        const k = M.pickIndex(M.plainSectors(lots.map((l) => l.amount)), uniform());
        await wheel.spin(lots[k].id, seconds, { rand: uniform, twist: surprise() });
        finishWheel(lots[k]);
        return;
      }
      // Elimination: one out per spin, shorter spins as the wheel empties, until one is left. With
      // auto-spin off it stops after each one and waits for the next press.
      const per = autoInput.checked ? Math.max(3, seconds / Math.max(1, lots.length - 1)) : seconds;
      while (lots.length > 1) {
        const sectors = M.eliminationSectors(lots.map((l) => l.amount));
        const k = M.pickIndex(sectors, uniform());
        await wheel.spin(lots[k].id, per, { rand: uniform, twist: surprise() });
        wheelOverlay("out", lots[k].name);
        await new Promise((r) => setTimeout(r, 900));
        eliminated.add(lots[k].id);
        lots = wheelLots();
        spinning = false;
        renderWheel();
        spinning = true;
        if (lots.length > 1 && !autoInput.checked) {
          wheelOverlay("left", fmt(L.wheel.left, { n: lots.length }));
          return;
        }
        await new Promise((r) => setTimeout(r, 700));
      }
      finishWheel(lots[0]);
    } finally {
      spinning = false;
      $("[data-wheel-spin]").disabled = false;
    }
  }

  function finishWheel(lot) {
    wheel.celebrate(lot.id);
    wheelOverlay("winner", lot.name);
    send("wheel.winner", { lotId: lot.id, mode: wheelMode });
  }

  // --- luck ----------------------------------------------------------------------------------------

  const luckEl = $("[data-luck]");
  let luckRun = null;
  const tally = { won: 0, burned: 0 };
  const muted = () => prefs().luckMuted === true;

  const Sound = window.AuctionLuckSound;
  function renderSound() {
    const btn = $("[data-luck-sound]");
    if (Sound) Sound.setMuted(muted());
    // A browser starts sound only after a click on the page: until then the button says so.
    if (!muted() && Sound && Sound.blocked()) btn.textContent = `🔇 ${L.luck.soundBlocked}`;
    else btn.textContent = muted() ? `🔇 ${L.luck.sound}` : `🔊 ${L.luck.sound}`;
  }
  // Turning the volume up is asking for sound: it lifts the mute too.
  if (window.auctionVolume) {
    window.auctionVolume.onChange((v) => {
      if (v > 0 && muted()) savePrefs({ luckMuted: false });
      if (!luckEl.hidden) renderSound();
    });
  }
  if (Sound) {
    const unlock = () => Sound.unlock().then(() => !luckEl.hidden && renderSound());
    document.addEventListener("pointerdown", unlock, { capture: true });
    document.addEventListener("keydown", unlock, { capture: true });
  }

  function showLuck(msg) {
    const roll = msg.roll;
    const play = window.AuctionLuckAnimations && window.AuctionLuckAnimations[roll.animation];
    if (luckRun) luckRun.skip();
    luckEl.hidden = false;
    luckEl.dataset.anim = roll.animation;
    $("[data-luck-title]").textContent = fmt(L.luck.checking, { donor: msg.donor || L.donations.manual, sum: money(roll.before) });
    $("[data-luck-message]").textContent = msg.message || "";
    $("[data-luck-result]").hidden = true;
    $("[data-luck-skip]").hidden = false;
    renderSound();
    const stage = $("[data-luck-stage]");
    if (!play) return revealLuck(roll);
    const run = play(stage, roll, { labels: L.luck, muted, donor: msg.donor || L.donations.manual });
    luckRun = run;
    // A roll cut short by the next one still counts, but only the one on screen shows its verdict.
    run.done.then(() => (luckRun === run ? revealLuck(roll) : countLuck(roll)));
  }

  function countLuck(roll) {
    if (roll.m === 0) tally.burned += roll.before;
    else if (roll.m > 1) tally.won += roll.after - roll.before;
    $("[data-luck-won]").textContent = money(tally.won);
    $("[data-luck-burned]").textContent = money(tally.burned);
  }

  function revealLuck(roll) {
    luckRun = null;
    $("[data-luck-skip]").hidden = true;
    const m = roll.m;
    const verdict = $("[data-luck-verdict]");
    verdict.textContent = m === 0 ? L.luck.burned : m === 1 ? L.luck.same : m >= 8 ? L.luck.jackpot : L.luck.win;
    verdict.className = `auction-luck-verdict ${m === 0 ? "is-burned" : m === 1 ? "is-same" : "is-win"}`;
    $("[data-luck-sum]").textContent = `${money(roll.before)} → ${money(roll.after)}  (×${m})`;
    if (Sound) Sound.verdict(m);
    $("[data-luck-result]").hidden = false;
    countLuck(roll);
  }

  $("[data-luck-skip]").addEventListener("click", () => luckRun && luckRun.skip());
  $("[data-luck-close]").addEventListener("click", () => {
    luckEl.hidden = true;
    $("[data-luck-stage]").replaceChildren();
  });
  $("[data-luck-sound]").addEventListener("click", async () => {
    // The click that unlocks sound is not also a click to mute it.
    const wasBlocked = Sound && Sound.blocked() && !muted();
    if (Sound) await Sound.unlock();
    if (!wasBlocked) savePrefs({ luckMuted: !muted() });
    renderSound();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !luckEl.hidden && !luckRun) $("[data-luck-close]").click();
  });

  // --- controls ------------------------------------------------------------------------------------

  function setTab(tab) {
    currentTab = tab;
    hideCard();
    $$("[data-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
    $$("[data-view]").forEach((v) => (v.hidden = v.dataset.view !== tab));
    if (tab === "wheel") {
      eliminated = new Set();
      wheelOverlay(null);
      renderWheel();
      if (wheel) wheel.celebrate(null);
    }
    savePrefs({ tab });
  }
  $$("[data-tab]").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
  $$("[data-wheel-mode]").forEach((b) =>
    b.addEventListener("click", () => {
      if (spinning) return;
      wheelMode = b.dataset.wheelMode;
      eliminated = new Set();
      wheelOverlay(null);
      if (wheel) wheel.celebrate(null);
      savePrefs({ wheelMode });
      renderWheel();
    })
  );
  $("[data-wheel-reset]").addEventListener("click", () => {
    if (spinning) return;
    eliminated = new Set();
    wheelOverlay(null);
    if (wheel) wheel.celebrate(null);
    renderWheel();
  });
  $("[data-wheel-all]").addEventListener("click", () => {
    if (!spinning) setExcluded(new Set());
  });
  $("[data-wheel-top]").addEventListener("change", (e) => {
    const n = Math.floor(Number(e.target.value));
    if (spinning || !(n > 0)) return;
    const keep = new Set(sortedLots().filter((l) => l.amount > 0).slice(0, n).map((l) => l.id));
    setExcluded(new Set(S.lots.filter((l) => !keep.has(l.id)).map((l) => l.id)));
  });
  $("[data-wheel-spin]").addEventListener("click", () => {
    if (wheel) wheel.celebrate(null);
    if (wheelLots().length <= 1 && eliminated.size) eliminated = new Set();
    renderWheel();
    spin();
  });
  document.addEventListener("keydown", (e) => {
    if (e.code === "Space" && currentTab === "wheel" && !/INPUT|TEXTAREA|SELECT|BUTTON/.test(document.activeElement.tagName)) {
      e.preventDefault();
      $("[data-wheel-spin]").click();
    }
  });

  $$("[data-dtab]").forEach((b) =>
    b.addEventListener("click", () => {
      donationTab = b.dataset.dtab;
      render();
    })
  );
  $("[data-done-search]").addEventListener("input", (e) => {
    doneQuery = e.target.value.trim();
    renderDonations();
  });
  lotSearch.addEventListener("input", () => applySearch(true));
  // The free space of the list takes a dropped donation as a new lot.
  dropTarget(lotsEl, (donationId) => send("donation.newLot", { id: donationId }));

  async function undo() {
    const r = await send("undo");
    if (r.ok) toast(L.undo.done, { kind: "info" });
    else if (r.error === "nothingToUndo") toast(L.undo.nothing, { kind: "info" });
  }
  document.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.code !== "KeyZ") return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (dialog.open) return;
    e.preventDefault();
    undo();
  });

  const addForm = $("[data-add-lot]");
  addForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = addForm.name.value.trim();
    if (!name) return;
    const r = await send("lot.add", { name, amount: addForm.amount.value.trim() });
    if (r.ok) {
      addForm.name.value = "";
      addForm.amount.value = "";
      addForm.name.focus();
    }
  });
  $("[data-add-as-donation]").addEventListener("click", async () => {
    const message = addForm.name.value.trim();
    const amount = addForm.amount.value.trim();
    if (!message || !(Number(amount.replace(",", ".")) > 0)) {
      addForm.reportValidity();
      return;
    }
    const r = await send("donation.add", { message, amount });
    if (r.ok) {
      addForm.name.value = "";
      addForm.amount.value = "";
      donationTab = "pending";
      render();
    }
  });

  $("[data-receiving]").addEventListener("click", () => send("receiving", { on: !view.receiving }));
  $("[data-timer-toggle]").addEventListener("click", () => send(S && S.timer.running ? "timer.pause" : "timer.start"));
  $("[data-timer-reset]").addEventListener("click", () => confirm(L.timer.resetConfirm) && send("timer.reset"));
  $$("[data-timer-add]").forEach((b) => b.addEventListener("click", () => send("timer.add", { seconds: Number(b.dataset.timerAdd) })));
  $("[data-finish]").addEventListener("click", () => confirm(L.finishConfirm) && send("auction.finish"));

  setTab(prefs().tab === "wheel" ? "wheel" : "lots");
  connect();
})();
