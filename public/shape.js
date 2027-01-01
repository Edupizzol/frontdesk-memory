// The customer's memory as a living shape of points. Each remembered fact raises and lights its own region;
// a changed fact sinks and grows back; a forgotten one breaks apart and drifts away.
// It only decorates: the same facts are always on the page as text.

const POINTS = 4600;
const DISSOLVE = 1900;
const REWRITE = 1000;
const SCATTER = 1300;
/** Where each fact sits. The upper three match the labels above the shape, the lower four those below it. */
const SPOTS = {
  name: [-0.64, 0.62, 0.46],
  address: [0.02, 0.88, 0.48],
  preferred_time: [0.68, 0.56, 0.46],
  phone: [-0.84, -0.3, 0.46],
  preferred_staff: [-0.34, -0.8, 0.5],
  reminder_channel: [0.34, -0.8, 0.5],
  books_for: [0.84, -0.3, 0.46],
};
const FIELDS = Object.keys(SPOTS);
const LEVELS = 6;
const BODY = [160, 144, 122];
const FACT = [255, 200, 55];
const REWRITTEN = [255, 250, 232];
const rgba = (color, alpha) => `rgb(${color.join(" ")} / ${alpha})`;
const shades = [BODY, FACT, REWRITTEN].map((color) => Array.from({ length: LEVELS }, (_, i) => rgba(color, 0.2 + (0.8 * i) / (LEVELS - 1))));

/** Points spread evenly over a sphere, each knowing which region it belongs to and how near its centre it is. */
const points = Array.from({ length: POINTS }, (_, i) => {
  const y = 1 - (2 * (i + 0.5)) / POINTS;
  const ring = Math.sqrt(1 - y * y);
  const angle = i * Math.PI * (3 - Math.sqrt(5));
  const [x, z] = [Math.cos(angle) * ring, Math.sin(angle) * ring];
  const point = { x, y, z, region: undefined, near: 0, drift: Math.random(), sway: Math.random() * 2 - 1 };
  for (const field of FIELDS) {
    const [a, b, c] = SPOTS[field];
    const closeness = ((x * a + y * b + z * c) / Math.hypot(a, b, c) - 0.89) / 0.11;
    if (closeness > point.near) Object.assign(point, { region: field, near: closeness });
  }
  return point;
});

/**
 * Draws on the canvas, centred on the visible [data-stage] element. Without motion it draws one still
 * picture for each change.
 */
export function createShape(canvas) {
  const context = canvas.getContext("2d");
  // The page works the same without the picture.
  if (!context) return { show() {}, scatter() {}, think() {} };
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const regions = Object.fromEntries(FIELDS.map((field) => [field, { version: undefined, height: 0, speed: 0, goneAt: -Infinity, changedAt: -Infinity }]));
  let place;
  let energy = 0;
  let wantedEnergy = 0;
  let scatteredAt = -Infinity;
  let previous = 0;
  let clock = 0;
  let requested = false;

  function stagePlace() {
    const stage = [...document.querySelectorAll("[data-stage]")].find((node) => node.offsetParent);
    if (!stage) return undefined;
    const box = stage.getBoundingClientRect();
    return { x: box.left + box.width / 2 + scrollX, y: box.top + box.height / 2 + scrollY, radius: Math.min(box.width, box.height) / 2 };
  }

  function draw(now) {
    requested = false;
    const step = still.matches ? 1 : Math.min(0.05, (now - previous) / 1000);
    previous = now;
    const { clientWidth: width, clientHeight: height } = canvas;
    const scale = Math.min(devicePixelRatio, 2);
    if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
    }
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);

    const target = stagePlace();
    if (target) {
      // Glides when the layout changes. Scrolling moves it with the page, because places are kept in page terms.
      const pull = still.matches || !place ? 1 : 1 - Math.exp(-step * 5);
      place ??= { ...target };
      for (const key in target) place[key] += (target[key] - place[key]) * pull;
      energy += (wantedEnergy - energy) * (still.matches ? 1 : 1 - Math.exp(-step * 3));
      if (!still.matches) clock += step * (1 + energy * 2.2);
      const y = place.y - scrollY;
      if (y + place.radius * 1.6 > 0 && y - place.radius * 1.6 < height) {
        grow(step);
        paint(now, place.x - scrollX, y, place.radius);
      }
    }
    if (!still.matches) request();
  }

  /** Each region is on a spring, so a new fact overshoots a little before it settles. */
  function grow(step) {
    for (const region of Object.values(regions)) {
      const wanted = region.version === undefined ? 0 : 1;
      if (still.matches) region.height = wanted;
      else if (wanted || region.goneAt === -Infinity) {
        region.speed += ((wanted - region.height) * 70 - region.speed * 10) * step;
        region.height += region.speed * step;
      }
    }
  }

  function paint(now, centreX, centreY, radius) {
    const turn = still.matches ? 0.1 : Math.sin(clock * 0.24) * 0.24;
    const [cos, sin] = [Math.cos(turn), Math.sin(turn)];
    const burst = (now - scatteredAt) / SCATTER;
    const scatter = !still.matches && burst < 1 ? Math.sin(Math.PI * burst) : 0;
    const size = Math.max(1, radius / 190);
    const batches = shades.map((levels) => levels.map(() => []));
    const state = {};
    for (const field of FIELDS) {
      const region = regions[field];
      const gone = (now - region.goneAt) / DISSOLVE;
      const changed = (now - region.changedAt) / REWRITE;
      state[field] = { height: region.height, gone, dip: !still.matches && changed < 1 ? Math.sin(Math.PI * changed) : 0 };
      if (region.goneAt !== -Infinity && gone >= 1) Object.assign(region, { height: 0, speed: 0 });
    }

    for (const point of points) {
      const { x, y, z, near } = point;
      const region = point.region && state[point.region];
      let reach = 0.7 + 0.035 * (1 + energy) * (Math.sin(x * 4 + clock * 0.8) + Math.sin(y * 5 - clock * 0.6)) + scatter * (0.1 + point.drift * 0.55);
      let alpha = 1;
      let color = 0;
      let lit = 0;
      if (region) {
        lit = region.height * near;
        reach += lit * 0.26 * (1 - region.dip * 1.15);
        color = lit > 0.06 ? (region.dip > 0.55 ? 2 : 1) : 0;
        if (region.gone < 1) {
          const away = region.gone * region.gone * (3 - 2 * region.gone);
          reach += away * (0.15 + point.drift * 0.75) * Math.min(1, near * 2);
          alpha = 1 - region.gone;
        } else if (region.gone < 1.5) alpha = (region.gone - 1) * 2;
      }
      const sway = region && region.gone < 1 ? point.sway * region.gone * 0.22 : 0;
      const turnedX = x * cos + z * sin + sway;
      const depth = z * cos - x * sin;
      const perspective = 1.75 / (1.9 - depth * 0.45);
      const front = (depth + 1) / 2;
      const strength = (0.08 + front * 0.92) * alpha * (1 - scatter * 0.35);
      if (strength < 0.03) continue;
      const level = Math.min(LEVELS - 1, Math.floor(strength * LEVELS));
      batches[color][level].push(centreX + turnedX * radius * reach * perspective, centreY - y * radius * reach * perspective, size * (0.8 + front * 0.9) * (color ? 1.35 : 1));
    }
    batches.forEach((levels, color) => levels.forEach((batch, level) => {
      context.fillStyle = shades[color][level];
      for (let i = 0; i < batch.length; i += 3) context.fillRect(batch[i], batch[i + 1], batch[i + 2], batch[i + 2]);
    }));
  }

  function request() {
    if (requested) return;
    requested = true;
    requestAnimationFrame(draw);
  }

  // With motion the loop never stops by itself; the browser pauses it in a hidden tab.
  for (const event of ["resize", "scroll"]) addEventListener(event, request, { passive: true });
  still.addEventListener("change", request);
  request();

  return {
    /** Takes [field, version] pairs. A new version of a field is a changed fact; a missing one was forgotten. */
    show(entries, { quietly = false } = {}) {
      const now = performance.now();
      const versions = new Map(entries);
      for (const field of FIELDS) {
        const region = regions[field];
        const version = versions.get(field);
        if (version === region.version) continue;
        if (version === undefined) region.goneAt = quietly || still.matches ? -Infinity : now;
        else {
          if (region.version !== undefined && !quietly) region.changedAt = now;
          region.goneAt = -Infinity;
        }
        region.version = version;
      }
      request();
    },
    /** The whole shape comes apart and gathers again, for a change of business or view. */
    scatter() {
      scatteredAt = performance.now();
      request();
    },
    /** Livelier while a reply is being written. */
    think(thinking) {
      wantedEnergy = thinking ? 1 : 0;
      request();
    },
  };
}
