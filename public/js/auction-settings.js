// The auction settings page (views/auctionSettings.ejs): the odds rows - add, remove, live shares,
// the coloured bar (its boundaries can be dragged) and the RTL, computed by the same AuctionLuck
// the server rolls with.
(function () {
  "use strict";
  const form = document.querySelector("[data-auction-settings]");
  const L = window.AuctionLuck;
  if (!form || !L) return;
  const list = form.querySelector("[data-odds]");
  const bar = form.querySelector("[data-odds-bar]");
  const rtlOut = form.querySelector("[data-rtl]");
  const rtlHint = form.querySelector("[data-rtl-hint]");

  function colorOf(m) {
    if (m === 0) return "#dc2626";
    if (m === 1) return "#6b7280";
    const t = Math.min(1, Math.log2(m) / 5);
    return `hsl(${45 - t * 10} ${70 + t * 25}% ${36 + t * 18}%)`;
  }

  function readOdds() {
    return [...list.querySelectorAll("[data-odds-row]")].map((row) => ({
      row,
      m: Number(row.querySelector('[name="oddsM"]').value),
      w: Number(String(row.querySelector('[name="oddsW"]').value).replace(",", ".")),
    }));
  }

  // The bar is rebuilt only when the set of outcomes it shows changes; otherwise its segments and
  // handles are resized in place, so a drag in progress keeps its handle under the pointer.
  let shownKey = "";
  let segs = [];
  let handles = [];

  function update() {
    const rows = readOdds();
    const odds = rows.map((r) => ({ m: Number.isFinite(r.m) ? r.m : 0, w: Number.isFinite(r.w) && r.w > 0 ? r.w : 0 }));
    const shares = L.chances(odds);
    rows.forEach((r, i) => {
      r.row.querySelector("[data-odds-share]").textContent = `${(shares[i] * 100).toFixed(1)}%`;
    });
    const visible = odds.map((o, i) => i).filter((i) => shares[i] > 0);
    const key = visible.map((i) => `${i}:${odds[i].m}`).join(",");
    if (key !== shownKey) {
      shownKey = key;
      bar.replaceChildren();
      segs = visible.map((i) => {
        const seg = document.createElement("div");
        seg.style.background = colorOf(odds[i].m);
        seg.className = "grid place-items-center text-[11px] font-bold text-white/90 border-r border-neutral-950/60 overflow-hidden";
        seg.textContent = `×${odds[i].m}`;
        bar.appendChild(seg);
        return seg;
      });
      handles = visible.slice(0, -1).map((i, k) => {
        const h = document.createElement("div");
        h.className = "auction-odds-handle";
        h.tabIndex = 0;
        h.setAttribute("role", "separator");
        h.setAttribute("aria-orientation", "vertical");
        h.dataset.a = String(i);
        h.dataset.b = String(visible[k + 1]);
        bar.appendChild(h);
        return h;
      });
    }
    let acc = 0;
    visible.forEach((i, k) => {
      segs[k].style.width = `${shares[i] * 100}%`;
      acc += shares[i];
      if (handles[k]) {
        handles[k].style.left = `${acc * 100}%`;
        handles[k].setAttribute("aria-label", `×${odds[i].m} / ×${odds[visible[k + 1]].m}`);
      }
    });
    const rtl = L.rtl(odds);
    rtlOut.textContent = rtl.toFixed(2).replace(".", ",");
    rtlHint.textContent = rtlHint.dataset.template.replace("{{sum}}", String(Math.round(rtl * 100)));
  }

  // Dragging a boundary of the bar moves weight between the two outcomes on either side of it; the
  // sum of all weights stays as it was, so every other share stays put too. Neither side goes
  // below a tenth of a percent of the sum - a segment dragged to nothing could not be grabbed back.
  const round1 = (x) => Math.round(x * 10) / 10;
  function setWeights(a, b, wa) {
    const rows = readOdds();
    const w = rows.map((r) => (Number.isFinite(r.w) && r.w > 0 ? r.w : 0));
    const total = w.reduce((s, x) => s + x, 0);
    const pair = w[a] + w[b];
    const min = Math.max(0.1, round1(total * 0.001));
    const next = Math.min(pair - min, Math.max(min, round1(wa)));
    rows[a].row.querySelector('[name="oddsW"]').value = String(round1(next));
    rows[b].row.querySelector('[name="oddsW"]').value = String(round1(pair - next));
    update();
  }

  let drag = null;
  bar.addEventListener("pointerdown", (e) => {
    const h = e.target.closest(".auction-odds-handle");
    if (!h) return;
    e.preventDefault();
    h.setPointerCapture(e.pointerId);
    h.classList.add("is-dragging");
    drag = { h, a: Number(h.dataset.a), b: Number(h.dataset.b) };
  });
  bar.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const rect = bar.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const w = readOdds().map((r) => (Number.isFinite(r.w) && r.w > 0 ? r.w : 0));
    const total = w.reduce((s, x) => s + x, 0);
    const before = w.slice(0, drag.a).reduce((s, x) => s + x, 0);
    setWeights(drag.a, drag.b, f * total - before);
  });
  const endDrag = () => {
    if (!drag) return;
    drag.h.classList.remove("is-dragging");
    drag = null;
  };
  bar.addEventListener("pointerup", endDrag);
  bar.addEventListener("pointercancel", endDrag);
  // Arrow keys move a focused boundary by half a percent of the sum.
  bar.addEventListener("keydown", (e) => {
    const h = e.target.closest(".auction-odds-handle");
    if (!h || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault();
    const a = Number(h.dataset.a);
    const w = readOdds().map((r) => (Number.isFinite(r.w) && r.w > 0 ? r.w : 0));
    const step = w.reduce((s, x) => s + x, 0) * 0.005 * (e.shiftKey ? 4 : 1);
    setWeights(a, Number(h.dataset.b), w[a] + (e.key === "ArrowRight" ? step : -step));
    const again = bar.querySelector(`.auction-odds-handle[data-a="${a}"]`);
    if (again) again.focus();
  });

  list.addEventListener("input", update);
  list.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-odds-remove]");
    if (!btn) return;
    if (list.querySelectorAll("[data-odds-row]").length <= 1) return;
    btn.closest("[data-odds-row]").remove();
    update();
  });
  form.querySelector("[data-odds-add]").addEventListener("click", () => {
    const rows = list.querySelectorAll("[data-odds-row]");
    if (rows.length >= L.MAX_ODDS) return;
    const copy = rows[rows.length - 1].cloneNode(true);
    const used = new Set(readOdds().map((r) => r.m));
    let m = 32;
    while (used.has(m) && m < 100) m++;
    copy.querySelector('[name="oddsM"]').value = String(m);
    copy.querySelector('[name="oddsW"]').value = "1";
    list.appendChild(copy);
    update();
  });
  update();
})();

// The rules editor: a contenteditable box with a Word-like toolbar. What it holds is read back into
// lib/auctionRules.js's document - text runs and their computed styles - and only that document is
// posted, so whatever markup the browser invents (or a paste brings) never reaches the server.
(function () {
  "use strict";
  const root = document.querySelector("[data-rules-editor]");
  const R = window.AuctionRules;
  if (!root || !R) return;
  const area = root.querySelector("[data-rte-area]");
  const field = root.querySelector("[data-rte-field]");
  const preview = root.querySelector("[data-rte-preview]");
  const sizeSelect = root.querySelector("[data-rte-size]");
  const colorInput = root.querySelector("[data-rte-color]");
  const initial = JSON.parse(document.getElementById("rules-data").textContent || "{}");

  R.render(initial, area);
  try {
    document.execCommand("styleWithCSS", false, true);
    document.execCommand("defaultParagraphSeparator", false, "div");
  } catch (_) {}

  // The selection is remembered while it is inside the box: the colour picker and the size select
  // take the focus away before their change arrives.
  let saved = null;
  document.addEventListener("selectionchange", () => {
    const sel = window.getSelection();
    if (sel.rangeCount && area.contains(sel.getRangeAt(0).commonAncestorContainer)) saved = sel.getRangeAt(0).cloneRange();
  });
  function restore() {
    area.focus();
    if (!saved) return;
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(saved);
  }

  function toHex(rgb) {
    const m = String(rgb).match(/\d+(\.\d+)?/g);
    if (!m || m.length < 3) return null;
    return "#" + m.slice(0, 3).map((n) => Math.round(Number(n)).toString(16).padStart(2, "0")).join("");
  }

  const BLOCK = /^(DIV|P|H[1-6]|LI|BLOCKQUOTE)$/;

  // The box -> a document. Each top-level block (or run of loose inline content) is a paragraph; a
  // <br> inside one starts the next.
  function read() {
    const base = getComputedStyle(area);
    const baseSize = parseFloat(base.fontSize);
    const baseColor = toHex(base.color);
    const blocks = [];
    let current = null;
    const startBlock = (el) => {
      const align = el ? getComputedStyle(el).textAlign : base.textAlign;
      current = { align: align === "start" ? "left" : align === "end" ? "right" : align, runs: [] };
      blocks.push(current);
    };
    function underlined(node) {
      for (let el = node.parentElement; el && el !== area.parentElement; el = el.parentElement) {
        if (el.tagName === "U" || /underline/.test(getComputedStyle(el).textDecorationLine)) return true;
        if (el === area) break;
      }
      return false;
    }
    function walk(node, blockEl) {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          if (!current) startBlock(blockEl);
          const text = child.nodeValue.replace(/\s+/g, " ");
          if (!text) continue;
          const st = getComputedStyle(child.parentElement);
          const run = { t: text };
          if (Number(st.fontWeight) >= 600) run.b = true;
          if (st.fontStyle === "italic") run.i = true;
          if (underlined(child)) run.u = true;
          const size = parseFloat(st.fontSize);
          if (Math.abs(size - baseSize) > 0.5) run.size = R.nearestSize(size);
          const color = toHex(st.color);
          if (color && color !== baseColor) run.color = color;
          current.runs.push(run);
        } else if (child.nodeType === 1) {
          if (child.tagName === "BR") {
            if (!current) startBlock(blockEl);
            current = null;
            continue;
          }
          if (BLOCK.test(child.tagName)) {
            current = null;
            startBlock(child);
            walk(child, child);
            current = null;
          } else walk(child, blockEl);
        }
      }
    }
    walk(area, null);
    return R.normalize({ blocks });
  }

  function sync() {
    const doc = read();
    field.value = JSON.stringify(doc);
    R.render(doc, preview);
  }

  root.querySelectorAll("[data-rte]").forEach((btn) => {
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", () => {
      restore();
      document.execCommand(btn.dataset.rte, false, null);
      sync();
    });
  });

  sizeSelect.addEventListener("change", () => {
    restore();
    // fontSize only knows 1-7; 7 marks the selection, and the marks are then set to real pixels.
    document.execCommand("fontSize", false, "7");
    area.querySelectorAll('font[size="7"]').forEach((f) => {
      const span = document.createElement("span");
      span.style.fontSize = `${sizeSelect.value}px`;
      while (f.firstChild) span.appendChild(f.firstChild);
      f.replaceWith(span);
    });
    area.querySelectorAll("[style]").forEach((el) => {
      if (el.style.fontSize === "xxx-large" || el.style.fontSize === "-webkit-xxx-large") el.style.fontSize = `${sizeSelect.value}px`;
    });
    sync();
  });

  colorInput.addEventListener("input", () => {
    restore();
    document.execCommand("foreColor", false, colorInput.value);
    sync();
  });

  // Pasted text arrives as text: a page copied from elsewhere brings no styles or markup.
  area.addEventListener("paste", (e) => {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData("text/plain");
    document.execCommand("insertText", false, text);
  });
  area.addEventListener("input", sync);
  area.closest("form").addEventListener("submit", sync);
  sync();
})();

// The roll animations as cards: a highlighted card is a ticked one, and each card plays its real
// animation (the same files the auction page uses), small and muted, over and over on a demo roll
// from the odds in the form - and, for the three that keep a donor's earlier rolls, with a couple
// of those. Only cards on screen play.
(function () {
  "use strict";
  const grid = document.querySelector("[data-anim-cards]");
  const L = window.AuctionLuck;
  const A = window.AuctionLuckAnimations;
  if (!grid || !L || !A) return;
  let labels = {};
  try {
    labels = JSON.parse(document.getElementById("auction-luck-labels").textContent);
  } catch (_) {}
  const STAGE_W = 960;
  const STAGE_H = 620;
  const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function formOdds() {
    const odds = [...document.querySelectorAll("[data-odds-row]")].map((row) => ({
      m: Number(row.querySelector('[name="oddsM"]').value),
      w: Number(String(row.querySelector('[name="oddsW"]').value).replace(",", ".")),
    }));
    return L.normalizeOdds(odds);
  }

  function demoRoll(key) {
    const odds = formOdds();
    const index = Math.max(0, L.pick(odds, Math.random()));
    const seed = () => 1 + Math.floor(Math.random() * 2147483646);
    const past = [];
    if (key === "darts" || key === "fishing" || key === "plinko") {
      for (let i = 0; i < 2; i++) past.push({ animation: key, m: odds[Math.max(0, L.pick(odds, Math.random()))].m, seed: seed() });
    }
    return { odds, index, m: odds[index].m, before: 100, after: L.apply(100, odds[index].m), seed: seed(), past, animation: key };
  }

  function sync() {
    grid.querySelectorAll("[data-anim-card]").forEach((card) => {
      card.classList.toggle("is-on", card.querySelector("input").checked);
    });
  }
  grid.addEventListener("change", sync);
  sync();

  grid.querySelectorAll("[data-anim-preview]").forEach((box) => {
    const key = box.dataset.animPreview;
    const stage = box.querySelector(".auction-anim-stage");
    stage.style.width = `${STAGE_W}px`;
    stage.style.height = `${STAGE_H}px`;
    let run = null;
    let visible = false;
    let timer = 0;
    const fit = () => {
      stage.style.transform = `scale(${box.clientWidth / STAGE_W})`;
    };
    function start() {
      clearTimeout(timer);
      if (!visible || !A[key]) return;
      run = A[key](stage, demoRoll(key), { labels, muted: () => true, donor: labels.demoDonor || "" });
      run.done.then(() => {
        run = null;
        if (!reduce) timer = setTimeout(start, 1600);
      });
    }
    new ResizeObserver(fit).observe(box);
    fit();
    new IntersectionObserver((entries) => {
      const was = visible;
      visible = entries[entries.length - 1].isIntersecting;
      if (visible && !was && !run) start();
      if (!visible && run) {
        clearTimeout(timer);
        const r = run;
        run = null;
        r.skip();
      }
    }).observe(box);
  });
})();

// "Test sound": a short phrase through the same voices the luck animations use, at the auction's
// volume - the previews above are muted, so this is the one place on the page that makes a sound.
(function () {
  "use strict";
  const btn = document.querySelector("[data-sound-test]");
  const S = window.AuctionLuckSound;
  if (!btn || !S) return;
  btn.addEventListener("click", async () => {
    await S.unlock();
    S.setMuted(false);
    S.verdict(4);
  });
})();

// "Changed and not saved": the form's fields are compared with what they held once every script
// above had filled them (the rules editor writes its hidden field on load and on every edit), so
// undoing a change by hand clears the mark again. While something is unsaved the save button sticks
// to the bottom of the window and leaving the page asks first.
(function () {
  "use strict";
  const form = document.querySelector("[data-auction-settings]");
  const bar = form && form.querySelector("[data-save-bar]");
  if (!form || !bar) return;
  const mark = bar.querySelector("[data-unsaved]");
  let labels = {};
  try {
    labels = JSON.parse(document.getElementById("auction-settings-labels").textContent);
  } catch (_) {}
  const snapshot = () => new URLSearchParams(new FormData(form)).toString();
  let saved = null;
  let dirty = false;
  let submitting = false;

  function check() {
    if (saved === null) return;
    dirty = snapshot() !== saved;
    bar.classList.toggle("is-dirty", dirty);
    mark.hidden = !dirty;
  }
  // Some controls change fields without an input event (the odds bar's drag, the editor's toolbar),
  // so a pointer release or a key is checked too, after the handler that made the change.
  const later = () => setTimeout(check, 0);
  ["input", "change"].forEach((type) => form.addEventListener(type, later));
  ["pointerup", "keyup", "click"].forEach((type) => form.addEventListener(type, later));
  form.addEventListener("submit", () => {
    submitting = true;
  });
  window.addEventListener("beforeunload", (e) => {
    if (!dirty || submitting) return;
    e.preventDefault();
    e.returnValue = labels.unsavedLeave || "";
    return e.returnValue;
  });
  function start() {
    saved = snapshot();
    check();
  }
  if (document.readyState === "complete") start();
  else window.addEventListener("load", start);
})();
