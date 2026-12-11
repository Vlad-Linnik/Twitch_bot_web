// The auction settings page (views/auctionSettings.ejs): the odds rows - add, remove, live shares,
// the coloured bar and the RTL, computed by the same AuctionLuck the server rolls with.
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

  function update() {
    const rows = readOdds();
    const odds = rows.map((r) => ({ m: Number.isFinite(r.m) ? r.m : 0, w: Number.isFinite(r.w) && r.w > 0 ? r.w : 0 }));
    const shares = L.chances(odds);
    rows.forEach((r, i) => {
      r.row.querySelector("[data-odds-share]").textContent = `${(shares[i] * 100).toFixed(1)}%`;
    });
    bar.replaceChildren();
    odds.forEach((o, i) => {
      if (!(shares[i] > 0)) return;
      const seg = document.createElement("div");
      seg.style.width = `${shares[i] * 100}%`;
      seg.style.background = colorOf(o.m);
      seg.className = "grid place-items-center text-[11px] font-bold text-white/90 border-r border-neutral-950/60 overflow-hidden";
      seg.textContent = `×${o.m}`;
      bar.appendChild(seg);
    });
    const rtl = L.rtl(odds);
    rtlOut.textContent = rtl.toFixed(2).replace(".", ",");
    rtlHint.textContent = rtlHint.dataset.template.replace("{{sum}}", String(Math.round(rtl * 100)));
  }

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
