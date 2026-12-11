// The auction's rules text, with formatting: paragraphs of runs, each run a piece of text with its
// own size, colour, bold, italic and underline, each paragraph with its alignment. Stored and sent
// as this structure, never as HTML - the page builds it from text nodes and style properties, so no
// markup the streamer pastes into the editor can reach anybody's page.
//
// One file for the server (normalizing what the settings form posts) and the browser (the editor on
// the settings page and the panel on the auction page): lib/sharedScripts.js serves it at
// /js/shared/auction-rules.js; it assigns module.exports under Node and window.AuctionRules in a
// plain <script>.
//
//   { blocks: [{ align: "left"|"center"|"right"|"justify", runs: [{ t, b?, i?, u?, size?, color? }] }] }
(function (root) {
  "use strict";

  const ALIGNS = ["left", "center", "right", "justify"];
  const SIZES = [11, 12, 13, 14, 16, 18, 20, 24, 28, 32, 40];
  const DEFAULT_SIZE = 14;
  const MAX_BLOCKS = 80;
  const MAX_RUNS = 60;
  const MAX_CHARS = 4000;
  const COLOR_RE = /^#[0-9a-f]{6}$/i;

  // eslint-disable-next-line no-control-regex
  const clean = (s) => String(s == null ? "" : s).replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "");

  function nearestSize(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return null;
    let best = SIZES[0];
    for (const s of SIZES) if (Math.abs(s - v) < Math.abs(best - v)) best = s;
    return best;
  }

  // Anything -> a valid document. A plain string (rules written before formatting existed) becomes
  // one paragraph per line.
  function normalize(input) {
    if (typeof input === "string") return fromText(input);
    const src = input && Array.isArray(input.blocks) ? input.blocks : [];
    let left = MAX_CHARS;
    const blocks = [];
    for (const b of src.slice(0, MAX_BLOCKS)) {
      if (!b || typeof b !== "object") continue;
      const runs = [];
      for (const r of (Array.isArray(b.runs) ? b.runs : []).slice(0, MAX_RUNS)) {
        if (!r || typeof r !== "object" || left <= 0) continue;
        const t = clean(r.t).replace(/\n/g, " ").slice(0, left);
        if (!t) continue;
        left -= t.length;
        const run = { t };
        if (r.b === true) run.b = true;
        if (r.i === true) run.i = true;
        if (r.u === true) run.u = true;
        const size = nearestSize(r.size);
        if (size && size !== DEFAULT_SIZE) run.size = size;
        if (typeof r.color === "string" && COLOR_RE.test(r.color)) run.color = r.color.toLowerCase();
        // Neighbouring runs of the same style become one.
        const prev = runs[runs.length - 1];
        if (prev && sameStyle(prev, run)) prev.t += run.t;
        else runs.push(run);
      }
      blocks.push({ align: ALIGNS.includes(b.align) ? b.align : "left", runs });
    }
    while (blocks.length && !blocks[blocks.length - 1].runs.length) blocks.pop();
    return { blocks };
  }

  function sameStyle(a, b) {
    return Boolean(a.b) === Boolean(b.b) && Boolean(a.i) === Boolean(b.i) && Boolean(a.u) === Boolean(b.u) && (a.size || null) === (b.size || null) && (a.color || null) === (b.color || null);
  }

  function fromText(text) {
    const lines = clean(text).replace(/\r\n?/g, "\n").slice(0, MAX_CHARS).split("\n").slice(0, MAX_BLOCKS);
    return normalize({ blocks: lines.map((line) => ({ align: "left", runs: line ? [{ t: line }] : [] })) });
  }

  function isEmpty(doc) {
    return !doc || !doc.blocks || !doc.blocks.some((b) => b.runs.some((r) => r.t.trim()));
  }

  function plainText(doc) {
    return (doc && doc.blocks ? doc.blocks : []).map((b) => b.runs.map((r) => r.t).join("")).join("\n");
  }

  // Browser: fills `container` with the document, built from elements and text nodes only.
  function render(doc, container) {
    const d = container.ownerDocument;
    container.replaceChildren();
    for (const b of normalize(doc).blocks) {
      const p = d.createElement("div");
      p.style.textAlign = b.align;
      p.style.minHeight = "1.2em";
      for (const r of b.runs) {
        const span = d.createElement("span");
        span.textContent = r.t;
        if (r.b) span.style.fontWeight = "700";
        if (r.i) span.style.fontStyle = "italic";
        if (r.u) span.style.textDecoration = "underline";
        if (r.size) span.style.fontSize = `${r.size}px`;
        if (r.color) span.style.color = r.color;
        p.appendChild(span);
      }
      if (!b.runs.length) p.appendChild(d.createElement("br"));
      container.appendChild(p);
    }
  }

  const api = { ALIGNS, SIZES, DEFAULT_SIZE, MAX_CHARS, normalize, fromText, isEmpty, plainText, render, nearestSize };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AuctionRules = api;
})(typeof window !== "undefined" ? window : globalThis);
