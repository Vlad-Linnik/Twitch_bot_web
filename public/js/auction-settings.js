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
