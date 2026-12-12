// What the drawn luck animations (plinko, darts, golf, fishing) share: the multiplier colours the
// case's cards use too, a crisp canvas of a fixed logical size, and the frame loop with skip().
//
// The donor appears in the scene as a stick figure with their name above the head (stickman,
// nameTag): the thrower in darts, the golfer, the angler.
//
// window.AuctionLuckKit: { colors(m), canvas(className, W, H), run({ step, end }), ease,
//                          stickman(g, pose), nameTag(g, text, x, y) }
(function () {
  "use strict";

  // Same steps as the case's cell classes (luck-cell-zero/one/low/high/top in input.css).
  function colors(m) {
    if (m === 0) return { fill: "#3f1418", edge: "#ef4444", text: "#fca5a5" };
    if (m === 1) return { fill: "#2a2e37", edge: "#9ca3af", text: "#e5e7eb" };
    if (m >= 16) return { fill: "#a16207", edge: "#fde047", text: "#fff7cc" };
    if (m >= 4) return { fill: "#4d3a07", edge: "#facc15", text: "#fde047" };
    return { fill: "#33290b", edge: "#a16207", text: "#fde68a" };
  }

  function canvas(className, W, H) {
    const el = document.createElement("canvas");
    el.className = `luck-canvas ${className}`;
    el.style.aspectRatio = `${W} / ${H}`;
    el.style.setProperty("--ar", String(W / H)); // input.css sizes the width from it
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    el.width = W * dpr;
    el.height = H * dpr;
    const g = el.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { el, g };
  }

  // A frame loop: step(elapsedMs, dtSeconds) returns true when the animation is over; end() draws
  // the final state. skip() jumps to end() at once; done resolves either way. With reduced motion
  // the end is drawn straight away.
  function run({ step, end }) {
    let resolve;
    const done = new Promise((r) => (resolve = r));
    let raf = 0;
    let t0 = 0;
    let last = 0;
    let finished = false;
    function finish() {
      if (finished) return;
      finished = true;
      cancelAnimationFrame(raf);
      try {
        end();
      } finally {
        resolve();
      }
    }
    function frame(now) {
      if (finished) return;
      if (!t0) t0 = last = now;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (step(now - t0, dt, now)) return finish();
      raf = requestAnimationFrame(frame);
    }
    const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) setTimeout(finish, 50);
    else raf = requestAnimationFrame(frame);
    return { done, skip: finish };
  }

  const ease = {
    out: (t) => 1 - Math.pow(1 - t, 3),
    inOut: (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
    in: (t) => t * t,
  };

  // A stick figure standing at (x, y) = between the feet, `h` tall. Angles are canvas radians (0 =
  // right, PI/2 = down); each arm is [upper, fore], each leg one angle. `lean` tilts the body
  // forward (positive = to the right). Returns where the hands and the head are, so a dart or a
  // club can be put in a hand and the name over the head.
  function stickman(g, pose) {
    const { x, y, h = 150, color = "#f1f5f9", lean = 0 } = pose;
    const armR = pose.armR || [2.0, 1.6];
    const armL = pose.armL || [1.3, 1.7];
    const legs = pose.legs || [1.85, 1.29];
    const lw = Math.max(3, h * 0.035);
    const legLen = h * 0.42;
    const hip = { x, y: y - legLen * Math.sin(legs[0]) * 0.98 };
    const bodyLen = h * 0.34;
    const neck = { x: hip.x + Math.sin(lean) * bodyLen, y: hip.y - Math.cos(lean) * bodyLen };
    const headR = h * 0.1;
    const head = { x: neck.x + Math.sin(lean) * headR * 1.1, y: neck.y - Math.cos(lean) * headR * 1.1 };
    const shoulder = { x: hip.x + Math.sin(lean) * bodyLen * 0.82, y: hip.y - Math.cos(lean) * bodyLen * 0.82 };
    const seg = h * 0.17;
    const limb = (from, a, len) => ({ x: from.x + Math.cos(a) * len, y: from.y + Math.sin(a) * len });
    g.save();
    g.lineCap = "round";
    g.lineJoin = "round";
    // Ground shadow.
    g.fillStyle = "rgba(0,0,0,0.3)";
    g.beginPath();
    g.ellipse(x, y + 2, h * 0.2, h * 0.04, 0, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = color;
    g.lineWidth = lw;
    const draw = (pts) => {
      g.beginPath();
      g.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
      g.stroke();
    };
    for (const a of legs) draw([hip, limb(hip, a, legLen)]);
    draw([hip, neck]);
    const elbowL = limb(shoulder, armL[0], seg);
    const handL = limb(elbowL, armL[1], seg);
    const elbowR = limb(shoulder, armR[0], seg);
    const handR = limb(elbowR, armR[1], seg);
    draw([shoulder, elbowL, handL]);
    draw([shoulder, elbowR, handR]);
    g.beginPath();
    g.arc(head.x, head.y, headR, 0, Math.PI * 2);
    g.fillStyle = color;
    g.fill();
    g.restore();
    return { handL, handR, head, headTop: { x: head.x, y: head.y - headR } };
  }

  // The donor's name on a dark pill, centred over (x, y) - the bottom edge of the pill.
  function nameTag(g, text, x, y) {
    let name = String(text || "").trim();
    if (!name) return;
    if (name.length > 22) name = `${name.slice(0, 21)}…`;
    g.save();
    g.font = "800 15px system-ui, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    const w = g.measureText(name).width + 16;
    const hgt = 24;
    const left = x - w / 2;
    const top = y - hgt - 6;
    g.fillStyle = "rgba(10,10,14,0.82)";
    g.strokeStyle = "#f59e0b";
    g.lineWidth = 1.5;
    g.beginPath();
    if (g.roundRect) g.roundRect(left, top, w, hgt, 8);
    else g.rect(left, top, w, hgt);
    g.fill();
    g.stroke();
    g.beginPath();
    g.moveTo(x - 5, top + hgt);
    g.lineTo(x + 5, top + hgt);
    g.lineTo(x, top + hgt + 5);
    g.closePath();
    g.fillStyle = "#f59e0b";
    g.fill();
    g.fillStyle = "#fde68a";
    g.fillText(name, x, top + hgt / 2 + 1);
    g.restore();
  }

  window.AuctionLuckKit = { colors, canvas, run, ease, stickman, nameTag };
})();
