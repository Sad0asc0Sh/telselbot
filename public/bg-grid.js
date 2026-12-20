// Original interactive kinetic lattice canvas background (Clivpn palette).
// Zero external dependencies; respects prefers-reduced-motion and visibility.
(() => {
  const canvas = document.getElementById("bg-grid");
  if (!canvas || !canvas.getContext) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const reduced =
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  const coarse =
    window.matchMedia?.("(pointer: coarse)").matches ?? false;

  const CELL = 52;
  const RADIUS = 225;
  const WARP = 18;
  const FRAME_MS = coarse ? 33 : 16;

  const PALETTE_DARK = {
    baseLine: [148, 185, 255, 0.105],
    baseNode: [165, 200, 255, 0.22],
    activeLine: [0, 180, 255, 0.78],
    activeNode: [124, 58, 237, 0.96],
    glow: "124,58,237",
    ripple: "0,180,255",
    pulses: ["0,180,255", "37,99,235", "124,58,237", "56,189,248", "168,85,247"],
    headAlpha: 0.96,
  };
  const PALETTE_LIGHT = {
    baseLine: [15, 35, 85, 0.085],
    baseNode: [37, 99, 235, 0.22],
    activeLine: [37, 99, 235, 0.56],
    activeNode: [124, 58, 237, 0.78],
    glow: "37,99,235",
    ripple: "37,99,235",
    pulses: ["0,160,230", "37,99,235", "124,58,237"],
    headAlpha: 0.84,
  };

  let pal =
    document.documentElement.dataset.theme === "light"
      ? PALETTE_LIGHT
      : PALETTE_DARK;

  let width = 0;
  let height = 0;
  let cols = 2;
  let rows = 2;
  let cellW = CELL;
  let cellH = CELL;

  const pointer = { x: -9999, y: -9999 };
  const goal = { x: -9999, y: -9999 };
  const ripples = [];
  const pulses = [];
  let spawnCooldown = 0;
  let lastTs = 0;
  let lastDraw = 0;
  let rafId = 0;

  const mix = (a, b, t) => a + (b - a) * t;
  const rgba = (c1, c2, t) =>
    `rgba(${Math.round(mix(c1[0], c2[0], t))},${Math.round(mix(c1[1], c2[1], t))},${Math.round(mix(c1[2], c2[2], t))},${mix(c1[3], c2[3], t).toFixed(3)})`;

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.max(1, Math.floor(width * dpr));
    canvas.height = Math.max(1, Math.floor(height * dpr));
    canvas.style.width = width + "px";
    canvas.style.height = height + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cols = Math.max(2, Math.ceil(width / CELL)) + 1;
    rows = Math.max(2, Math.ceil(height / CELL)) + 1;
    cellW = width / (cols - 1);
    cellH = height / (rows - 1);
  }

  function warpNode(gx, gy, col, row, now) {
    const margin = 1.4;
    const cx = Math.min(col / margin, (cols - 1 - col) / margin, 1);
    const cy = Math.min(row / margin, (rows - 1 - row) / margin, 1);
    const pin = cx * cx * cy * cy;

    let ox = 0;
    let oy = 0;

    for (let i = 0; i < ripples.length; i++) {
      const rp = ripples[i];
      const dx = gx - rp.x;
      const dy = gy - rp.y;
      const dist = Math.hypot(dx, dy);
      const band = 54;
      const delta = dist - rp.radius;
      if (dist > 0 && Math.abs(delta) < band) {
        const force =
          (1 - Math.abs(delta) / band) * rp.alpha * 14 * pin;
        const dir = delta < 0 ? 1 : -1;
        ox += (dx / dist) * force * dir;
        oy += (dy / dist) * force * dir;
      }
    }

    const dx = gx - pointer.x;
    const dy = gy - pointer.y;
    const dist = Math.hypot(dx, dy);
    const near = Math.max(0, 1 - dist / RADIUS) * pin;

    if (dist > 0 && dist < RADIUS && pin > 0) {
      const u = dist / RADIUS;
      const amt = (1 - u) * (1 - u) * Math.min(1, dist / 60) * WARP * pin;
      ox -= (dx / dist) * amt;
      oy -= (dy / dist) * amt;
    }

    return { x: gx + ox, y: gy + oy, p: near, now };
  }

  function makePulse() {
    const startC = Math.floor(Math.random() * cols);
    const startR = Math.floor(Math.random() * rows);
    const endC = Math.max(
      0,
      Math.min(cols - 1, startC + Math.floor((Math.random() - 0.5) * 18)),
    );
    const endR = Math.max(
      0,
      Math.min(rows - 1, startR + Math.floor((Math.random() - 0.5) * 12)),
    );
    const steps = [];
    let c = startC;
    let r = startR;
    steps.push([c, r]);
    const hFirst = Math.random() < 0.5;
    const moveH = () => {
      while (c !== endC) {
        c += endC > c ? 1 : -1;
        steps.push([c, r]);
      }
    };
    const moveV = () => {
      while (r !== endR) {
        r += endR > r ? 1 : -1;
        steps.push([c, r]);
      }
    };
    if (hFirst) {
      moveH();
      moveV();
    } else {
      moveV();
      moveH();
    }
    if (steps.length > 5) {
      pulses.push({
        steps,
        pos: 0,
        speed: 14 + Math.random() * 10,
        rgb: pal.pulses[Math.floor(Math.random() * pal.pulses.length)],
      });
    }
  }

  function render(now) {
    ctx.clearRect(0, 0, width, height);
    const dt = lastTs ? Math.min(0.05, Math.max(0, (now - lastTs) / 1000)) : 0;
    lastTs = now;

    for (let i = ripples.length - 1; i >= 0; i--) {
      const rp = ripples[i];
      const age = (now - rp.born) / 1000;
      rp.radius = age * 360;
      rp.alpha = Math.max(0, 1 - age * 1.15);
      if (rp.alpha <= 0) ripples.splice(i, 1);
    }

    const grid = new Array(rows);
    for (let r = 0; r < rows; r++) {
      const rowArr = new Array(cols);
      for (let c = 0; c < cols; c++) {
        rowArr[c] = warpNode(c * cellW, r * cellH, c, r, now);
      }
      grid[r] = rowArr;
    }

    const segment = (a, b) => {
      const avg = (a.p + b.p) * 0.5;
      const e = avg * avg * (3 - 2 * avg);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = rgba(pal.baseLine, pal.activeLine, e);
      ctx.lineWidth = mix(0.65, 1.35, e);
      ctx.stroke();
    };

    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols - 1; c++) segment(grid[r][c], grid[r][c + 1]);
    for (let c = 0; c < cols; c++)
      for (let r = 0; r < rows - 1; r++) segment(grid[r][c], grid[r + 1][c]);

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const pt = grid[r][c];
        const e = pt.p * pt.p * (3 - 2 * pt.p);
        const rad = mix(1.4, 3.0, e);
        if (e > 0.28) {
          const gr = rad + (e - 0.28) * 9;
          const g = ctx.createRadialGradient(pt.x, pt.y, rad * 0.4, pt.x, pt.y, gr);
          g.addColorStop(0, `rgba(${pal.glow},${(e * 0.28).toFixed(3)})`);
          g.addColorStop(1, `rgba(${pal.glow},0)`);
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, gr, 0, Math.PI * 2);
          ctx.fillStyle = g;
          ctx.fill();
        }
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, rad, 0, Math.PI * 2);
        ctx.fillStyle = rgba(pal.baseNode, pal.activeNode, e);
        ctx.fill();
      }
    }

    if (!reduced) {
      spawnCooldown -= dt;
      if (spawnCooldown <= 0 && pulses.length < (coarse ? 5 : 10)) {
        spawnCooldown = coarse ? 0.55 : 0.28;
        makePulse();
      }
      for (let i = pulses.length - 1; i >= 0; i--) {
        const pl = pulses[i];
        pl.pos += pl.speed * dt;
        const maxIdx = pl.steps.length - 1;
        if (pl.pos >= maxIdx) {
          const [ec, er] = pl.steps[maxIdx];
          const endPt = grid[er]?.[ec];
          if (endPt) {
            ripples.push({
              x: endPt.x,
              y: endPt.y,
              radius: 0,
              alpha: 0.55,
              born: now,
            });
          }
          pulses.splice(i, 1);
          continue;
        }
        for (let tail = 5; tail >= 0; tail--) {
          const u = pl.pos - tail * 0.55;
          if (u < 0) continue;
          const i0 = Math.floor(u);
          const i1 = Math.min(maxIdx, i0 + 1);
          const f = u - i0;
          const [c0, r0] = pl.steps[i0];
          const [c1, r1] = pl.steps[i1];
          const p0 = grid[r0]?.[c0];
          const p1 = grid[r1]?.[c1];
          if (!p0 || !p1) continue;
          const px = mix(p0.x, p1.x, f);
          const py = mix(p0.y, p1.y, f);
          if (tail === 0) {
            const g = ctx.createRadialGradient(px, py, 0, px, py, 16);
            g.addColorStop(0, `rgba(${pl.rgb},0.52)`);
            g.addColorStop(1, `rgba(${pl.rgb},0)`);
            ctx.beginPath();
            ctx.arc(px, py, 16, 0, Math.PI * 2);
            ctx.fillStyle = g;
            ctx.fill();
          }
          ctx.beginPath();
          ctx.arc(px, py, tail === 0 ? 3.5 : Math.max(1, 2.7 - tail * 0.35), 0, Math.PI * 2);
          ctx.fillStyle =
            tail === 0
              ? `rgba(255,255,255,${pal.headAlpha})`
              : `rgba(${pl.rgb},${((1 - tail / 6) * 0.78).toFixed(3)})`;
          ctx.fill();
        }
      }
    }

    for (let i = 0; i < ripples.length; i++) {
      const rp = ripples[i];
      ctx.beginPath();
      ctx.arc(rp.x, rp.y, Math.max(0, rp.radius), 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(${pal.ripple},${(rp.alpha * 0.24).toFixed(3)})`;
      ctx.lineWidth = 1.25;
      ctx.stroke();
    }
  }

  function loop(now) {
    rafId = requestAnimationFrame(loop);
    if (document.hidden || now - lastDraw < FRAME_MS) return;
    lastDraw = now;
    pointer.x = mix(pointer.x, goal.x, 0.09);
    pointer.y = mix(pointer.y, goal.y, 0.09);
    render(now);
  }

  window.addEventListener("resize", () => {
    resize();
    if (reduced) render(performance.now());
  });
  window.addEventListener(
    "mousemove",
    (e) => {
      goal.x = e.clientX;
      goal.y = e.clientY;
    },
    { passive: true },
  );
  window.addEventListener(
    "touchmove",
    (e) => {
      if (e.touches[0]) {
        goal.x = e.touches[0].clientX;
        goal.y = e.touches[0].clientY;
      }
    },
    { passive: true },
  );
  window.addEventListener(
    "click",
    (e) => {
      if (reduced) return;
      ripples.push({
        x: e.clientX,
        y: e.clientY,
        radius: 0,
        alpha: 0.9,
        born: performance.now(),
      });
    },
    { passive: true },
  );

  // Sync palette immediately whenever theme switches
  window.SUB_BG_SYNC = () => {
    pal =
      document.documentElement.dataset.theme === "light"
        ? PALETTE_LIGHT
        : PALETTE_DARK;
    if (reduced) render(performance.now());
  };

  resize();
  if (reduced) {
    render(performance.now());
  } else {
    rafId = requestAnimationFrame(loop);
  }
})();
