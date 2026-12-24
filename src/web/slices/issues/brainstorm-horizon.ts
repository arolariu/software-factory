import type { BrainstormPost } from '../../../shared/slices/issues/brainstorm.js';

type Context = CanvasRenderingContext2D;
type Point = { x: number; y: number };
type Lens = { width: number; height: number; cx: number; cy: number; radius: number; inset: number };

const circle = Math.PI * 2;
const tilt = -.185;
const rose = '#b11f4b';
const pearl = '#e0a5b7';
const star = '#ffffff';
const palette = Array.from({ length: 101 }, (_, i) =>
  `rgb(${177 + .78 * i} ${31 + 2.24 * i} ${75 + 1.8 * i})`);
const tint = (light: number) => palette[Math.min(100, Math.max(0, Math.round(light * 100)))]!;

function randomSequence() {
  let seed = 31565;
  return () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
}

function dot(ctx: Context, x: number, y: number, radius: number, color: string, alpha = 1) {
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, circle);
  ctx.fill();
}

function glow(ctx: Context, x: number, y: number, rx: number, ry: number, color: string, alpha: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(rx, ry);
  const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  gradient.addColorStop(0, color);
  gradient.addColorStop(.28, `${color}80`);
  gradient.addColorStop(1, `${color}00`);
  ctx.fillStyle = gradient;
  ctx.globalAlpha = alpha;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}

// The light from the far edge of the disk bends over and under the shadow.
const bend = (x: number, d: number) => Math.sqrt(1 + (Math.abs(x) / (1.06 + .065 * d)) ** 6);
function arch(x: number, d: number, side: number) {
  const t = Math.sqrt(Math.max(0, 1 - x * x / (d * d)));
  return side > 0 ? (.067 * d + .92 / bend(x, d)) * t ** .42 : -(.154 * d + .89 / bend(x, d)) * t ** .54;
}

function center(ctx: Context, { cx, cy, radius }: Lens) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(tilt);
  ctx.scale(radius, radius);
}

// This canvas stays in place between resizes. Only the transparent foreground moves.
function paintDisk(ctx: Context, lens: Lens) {
  const { width, height, cx, cy, radius } = lens;
  const random = randomSequence();
  ctx.fillStyle = '#0c090b';
  ctx.fillRect(0, 0, width, height);
  glow(ctx, cx, cy, width * .55, height * .92, rose, .105);
  for (let i = 0; i < width * height / 220; i++) {
    const x = random() * width, y = random() * height, k = random();
    dot(ctx, x, y, .22 + k ** 6 * .63, star, (.1 + random() * .56) * (.45 + k * .55));
    if (k > .987) {
      ctx.fillRect(x - 1.7, y - .22, 3.4, .44);
      ctx.fillRect(x - .22, y - 1.7, .44, 3.4);
    }
  }
  center(ctx, lens);
  glow(ctx, 0, 0, 4.6, 1.2, rose, .28);
  glow(ctx, 0, -.17, 2.1, 1.8, rose, .30);
  glow(ctx, -.6, 0, 3.8, .40, pearl, .22);
  for (const side of [1, -1]) {
    for (let i = 0; i < 1850; i++) {
      const d = 1.12 + random() ** 1.4 * 3.75;
      const x = -d + random() * d * 2, end = Math.min(d, x + .07 + random() ** 3 * 1.25);
      const a = arch(x, d, side), b = arch(end, d, side), mid = (x + end) / 2;
      const light = Math.exp(-(d - 1.12) * 1.05);
      ctx.beginPath();
      ctx.moveTo(x, a);
      ctx.quadraticCurveTo(mid, 2 * arch(mid, d, side) - (a + b) / 2, end, b);
      ctx.strokeStyle = tint(light ** 2 * .9);
      ctx.globalAlpha = (.06 + random() * .50) * light * (side > 0 ? .48 : 1);
      ctx.lineWidth = (.35 + random() * .95) / radius;
      ctx.stroke();
    }
  }
  ctx.globalCompositeOperation = 'lighter';
  ctx.strokeStyle = pearl;
  for (const [r, weight, alpha] of [[.898, 30, .068], [.9, 13, .11], [.9, 4, .3], [.9, 1.1, .88], [.93, .6, .6]] as const) {
    ctx.lineWidth = weight / radius;
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, circle);
    ctx.stroke();
  }
  ctx.globalCompositeOperation = 'source-over';
  dot(ctx, 0, 0, .884, '#010101');
  ctx.save();
  ctx.clip();
  glow(ctx, 0, .12, 1.2, .29, rose, .26);
  ctx.restore();
  for (let i = 0; i < 4600; i++) {
    const d = 1.03 + random() ** 1.35 * 3.78, a = random() * Math.PI;
    const b = Math.min(Math.PI, a + .018 + random() ** 4 * .97);
    const light = Math.exp(-.68 * (d - 1.03));
    ctx.beginPath();
    ctx.ellipse(0, 0, d, d * (.118 + .022 * (random() - .5)) + .032, 0, a, b);
    ctx.strokeStyle = tint(.075 + light * .77 + random() * .27 - (d - 1) * .095);
    ctx.globalAlpha = Math.min(1, (.1 + random() * .72) * light * (.95 - .44 * Math.cos(a)));
    ctx.lineWidth = (.29 + random() * .78) / radius;
    ctx.stroke();
  }
  ctx.globalCompositeOperation = 'lighter';
  glow(ctx, -1.1, .12, 2.05, .24, pearl, .51);
  glow(ctx, 1.26, .055, 1.65, .17, rose, .27);
  ctx.fillStyle = pearl;
  for (let i = 0; i < 3300; i++) {
    const x = (random() - .5) * 9.2, y = (random() + random() + random() - 1.5) * .20;
    if (Math.abs(x) < .84 && y < .12) continue;
    ctx.globalAlpha = Math.exp(-Math.abs(x + 1) * .44 - .5) * (.1 + random() * .9);
    ctx.fillRect(x, y, (.5 + random() * 3.4) / radius, (.35 + random() * .68) / radius);
  }
  ctx.restore();
  ctx.globalAlpha = 1;
}

function gas() {
  const random = randomSequence();
  return Array.from({ length: 10 }, (_, band) => ({
    brightness: band / 9,
    particles: Array.from({ length: 84 }, () => {
      const d = 1.055 + random() ** 1.7 * 3.35;
      return { d, angle: random() * circle, length: random(), speed: 1.68 / d ** 1.46 };
    }),
  }));
}

function rotate(ctx: Context, lens: Lens, streams: ReturnType<typeof gas>, seconds: number) {
  center(ctx, lens);
  for (const { brightness, particles } of streams) {
    ctx.lineWidth = (.44 + brightness * .76) / lens.radius;
    ctx.strokeStyle = tint(.6 * brightness);
    ctx.globalAlpha = .095 + brightness ** 3 * .55;
    ctx.beginPath();
    for (const { d, angle, length, speed } of particles) {
      const a = angle + seconds * speed, x = d * Math.cos(a), z = Math.sin(a);
      const offset = .048 * (length - .5);
      if (z < 0) {
        const y = arch(x, d, -1) + offset;
        if (x * x + y * y < .83) continue;
        const end = Math.min(d, x - z * (.012 + .066 * length));
        ctx.moveTo(x, y);
        ctx.lineTo(end, arch(end, d, -1) + offset);
      } else {
        const y = z * (.132 * d + .016) + offset;
        ctx.moveTo(x, y);
        ctx.lineTo(x - z * (.022 + length * .11), y + Math.cos(a) * .01);
      }
    }
    ctx.stroke();
  }
  ctx.lineWidth = 1.4 / lens.radius;
  ctx.strokeStyle = star;
  ctx.globalAlpha = .55;
  ctx.beginPath();
  for (let j = 0; j < 6; j++) {
    const angle = seconds * (1.55 + j * .06) + circle * j / 6;
    ctx.moveTo(Math.cos(angle) * .901, Math.sin(angle) * .901);
    ctx.arc(0, 0, .901, angle, angle + .16);
  }
  ctx.stroke();
  ctx.restore();
}

function route({ x, y }: Point, { width, cx, cy, radius }: Lens) {
  const side = Math.sign(x - cx);
  const lift = Math.min(1, Math.max(-1, (y - cy) / radius));
  const end = { x: cx + side * .82 * radius, y: cy + lift * .28 * radius };
  const lead = x - side * width * .095, tail = cx + side * 1.85 * radius, high = cy + lift * 1.2 * radius;
  const line = new Path2D();
  line.moveTo(x, y);
  line.bezierCurveTo(lead, y, tail, high, end.x, end.y);
  const points = Array.from({ length: 141 }, (_, i) => {
    const f = i / 140, u = 1 - f;
    return {
      x: u ** 3 * x + 3 * u * u * f * lead + 3 * u * f * f * tail + f ** 3 * end.x,
      y: u ** 3 * y + 3 * u * u * f * y + 3 * u * f * f * high + f ** 3 * end.y,
    };
  });
  return { line, points, side, angle: Math.atan2(end.y - cy, end.x - cx) };
}

function transmit(ctx: Context, lens: Lens, path: ReturnType<typeof route>, phase: number, label: string) {
  ctx.save();
  ctx.strokeStyle = pearl;
  ctx.lineWidth = 1.3;
  ctx.globalAlpha = .5;
  ctx.stroke(path.line);
  if (phase < .7) {
    const tip = Math.round((phase / .7) ** 1.55 * 140);
    for (let i = 1; i <= Math.min(tip, 26); i++) {
      const p = path.points[tip - i]!;
      dot(ctx, p.x, p.y, 2.1 - i * .065, pearl, .66 - i * .024);
    }
    const { x, y } = path.points[tip]!;
    glow(ctx, x, y, 14, 14, rose, .95);
    dot(ctx, x, y, 3.2, star);
    if (label && lens.width >= 560 && path.side && phase < .64) {
      ctx.font = '600 12px "Segoe UI", sans-serif';
      const width = Math.min(ctx.measureText(label).width + 20, lens.width - 2 * lens.inset);
      const tx = Math.max(lens.inset, Math.min(lens.width - width - lens.inset, x - (path.side > 0 ? width : 0)));
      const ty = Math.max(6, Math.min(lens.height - 54, y < lens.cy ? y + 10 : y - 36));
      const scale = Math.min(1, (.64 - phase) / .25);
      ctx.translate(x, y);
      ctx.scale(scale, scale);
      ctx.translate(-x, -y);
      ctx.globalAlpha = scale;
      ctx.fillStyle = '#0c090bf2';
      ctx.strokeStyle = '#e0a5b78c';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(tx, ty, width, 26, 7);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = star;
      ctx.textBaseline = 'middle';
      ctx.fillText(label, tx + 10, ty + 13, width - 20);
    }
  } else if (phase < 1) {
    const absorbed = (phase - .7) / .3;
    for (let i = 0; i < 32; i++) {
      const offset = absorbed - i * .006;
      if (offset < 0) break;
      const a = path.angle + offset * 4.65, r = lens.radius * (.9 - .32 * offset);
      dot(ctx, lens.cx + Math.cos(a) * r, lens.cy + Math.sin(a) * r, 2 - i * .04, pearl, (1 - i / 32) * (1 - offset));
    }
  }
  ctx.restore();
}

function packet(post: BrainstormPost, start: number | null) {
  const text = post.text.trim().replace(/\s+/g, ' ');
  return { peer: post.peer ?? 0, label: text.length > 24 ? `${text.slice(0, 23)}…` : text, start };
}

export function createHorizon(base: HTMLCanvasElement, overlay: HTMLCanvasElement,
  onGroup: (count: number) => void, onDraining: (draining: boolean) => void) {
  const background = base.getContext('2d', { alpha: false });
  const ctx = overlay.getContext('2d');
  if (!background || !ctx) return null;
  const paths = new Map<number, ReturnType<typeof route>>();
  const streams = gas();
  let lens: Lens | undefined;
  let active = false, motion = false, visible = false;
  let frame = 0, last = 0, clock = 0;
  let received: number | undefined, selected: number | undefined;
  let flights: ReturnType<typeof packet>[] = [];
  let inspection: ReturnType<typeof packet> | undefined;
  let grouped = 0;
  const duration = 1_950, spacing = 180, capacity = 8;
  const moving = () => motion && (active || flights.length > 0);

  function clearFlights() {
    flights = [];
    if (grouped) onGroup(grouped = 0);
    onDraining(false);
  }

  function paint() {
    if (!lens || !ctx) return;
    ctx.clearRect(0, 0, lens.width, lens.height);
    while (flights.length && clock - flights[0]!.start! >= duration) flights.shift();
    if (!flights.length && grouped) onGroup(grouped = 0);
    if (!active && !flights.length) onDraining(false);
    if (moving()) rotate(ctx, lens, streams, clock / 1000);
    if (inspection && (!moving() || selected !== received)) {
      const path = paths.get(inspection.peer);
      if (path) transmit(ctx, lens, path, .36, moving() ? '' : inspection.label);
    }
    const latest = flights.findLast(flight => flight.start! <= clock);
    for (const flight of flights) {
      const phase = (clock - flight.start!) / duration;
      if (phase < 0) break;
      const path = paths.get(flight.peer);
      if (path) transmit(ctx, lens, path, phase, latest === flight ? flight.label : '');
    }
  }

  function animate(now: number) {
    if (now - last >= 32) {
      clock += Math.min(80, now - last);
      last = now;
      paint();
    }
    if (moving()) frame = requestAnimationFrame(animate);
  }
  function refresh() {
    cancelAnimationFrame(frame);
    if (!visible || document.hidden || !lens) {
      clearFlights();
      return;
    }
    paint();
    last = performance.now();
    if (moving()) frame = requestAnimationFrame(animate);
  }
  const resize = new ResizeObserver(() => {
    const { width, height, left, top } = base.getBoundingClientRect();
    if (!width || !height) return;
    const dpi = Math.min(2, devicePixelRatio);
    const cx = width / 2;
    lens = { width, height, cx, cy: height * .51, radius: Math.min(height * .304, width * .114), inset: 0 };
    base.width = overlay.width = Math.round(width * dpi);
    base.height = overlay.height = Math.round(height * dpi);
    background.scale(dpi, dpi);
    ctx.scale(dpi, dpi);
    paintDisk(background, lens);
    paths.clear();
    paths.set(0, route({ x: cx, y: height - 16 }, lens));
    const seats = base.parentElement!.querySelectorAll<HTMLElement>('[data-peer]');
    background.lineWidth = .8;
    background.setLineDash([2, 5]);
    background.strokeStyle = seats.length > 6 ? '#ffffff22' : '#ffffff44';
    for (const seat of seats) {
      const box = seat.getBoundingClientRect();
      const x = (box.left - left < cx ? box.right : box.left) - left;
      lens.inset = Math.max(lens.inset, Math.min(x, width - x) + 6);
      const path = route({ x, y: box.top - top + box.height / 2 }, lens);
      paths.set(Number(seat.dataset['peer']), path);
      background.stroke(path.line);
    }
    refresh();
  });
  const visibility = new IntersectionObserver(entries => {
    visible = entries.at(-1)!.isIntersecting;
    refresh();
  });
  resize.observe(base);
  visibility.observe(base);
  document.addEventListener('visibilitychange', refresh);
  return {
    update(posts: readonly BrainstormPost[], post: BrainstormPost | undefined, discussing: boolean, enabled: boolean) {
      // A local selection, a reopened board and catch-up after browsing are not new sends.
      const previous = received;
      received = posts.at(-1)?.sequence;
      if (post?.sequence === selected && active === discussing && motion === enabled && previous === received) return;
      const live = active || discussing;
      active = discussing;
      motion = enabled;
      selected = post?.sequence;
      inspection = post && (!active || !motion || selected !== received) ? packet(post, null) : undefined;
      if (!motion) clearFlights();
      if (live && motion && visible && !document.hidden && previous !== undefined && received !== previous) {
        const arrivals = posts.filter(p => p.sequence > previous);
        // Reserve a final slot for the revision even if the previous burst filled the queue.
        const spaces = Math.max(0, capacity + Number(!active) - flights.length);
        const incoming = arrivals.slice(0, spaces);
        if (arrivals.length > spaces) {
          grouped += arrivals.length - spaces;
          onGroup(grouped);
          if (!active && spaces) incoming[spaces - 1] = arrivals.at(-1)!;
        }
        for (const message of incoming) {
          const start = Math.max(clock, (flights.at(-1)?.start ?? -spacing) + spacing);
          flights.push(packet(message, start));
        }
      }
      onDraining(!active && flights.length > 0);
      refresh();
    },
    destroy() {
      cancelAnimationFrame(frame);
      resize.disconnect();
      visibility.disconnect();
      document.removeEventListener('visibilitychange', refresh);
    },
  };
}
