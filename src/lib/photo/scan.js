// src/lib/photo/scan.js
// Document scanner (like CamScanner), pure pixel arrays — runs in the browser and in Node (tests).
//   findPage(px, W, H)            → the page's 4 corners in a phone photo (paper on a table)
//   pagePaper(corners, choice)    → the paper size to flatten to (A4 / Legal / Letter / the photo's own shape)
//   warpPage(px, W, H, corners, w, h) → the page flattened to w × h (bicubic, sharp text)
//   cleanPage(px, w, h, mode)     → the scan look: shadows and grey paper → white, text dark and sharp, colours kept
// px = RGBA Uint8ClampedArray / Uint8Array.

/** @typedef {{ x: number, y: number }} Pt */

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const smooth = (a, b, v) => {
    const t = clamp((v - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
};

// ───────────────────────────── papers ─────────────────────────────

/** mm, portrait. Legal = Bangladesh stamp paper. */
export const scanPapers = [
    { id: "auto", label: "Auto (match the page)" },
    { id: "a4", label: "A4", w: 210, h: 297 },
    { id: "legal", label: "Legal / stamp paper", w: 215.9, h: 355.6 },
    { id: "letter", label: "Letter", w: 215.9, h: 279.4 },
];

/** Pixels per mm of the scan: 200 DPI (sharp print, small PDF). */
export const SCAN_PX_PER_MM = 200 / 25.4;

/**
 * The paper a page is flattened to. "auto": the shape measured in the photo, snapped to A4 / Legal / Letter when it is
 * within 7 % (perspective makes the measured shape a little off); a page of another shape keeps its own (e.g. a receipt).
 * Landscape pages stay landscape.
 * @returns {{ w: number, h: number, id: string }} mm
 */
export function pagePaper(corners, choice = "auto", W = 0, H = 0) {
    const wh = trueShape(corners, W, H);
    const landscape = wh > 1;
    const ratio = landscape ? wh : 1 / wh;
    let p = scanPapers.find((x) => x.id === choice && x.w);
    if (!p) {
        let best = null;
        for (const x of scanPapers) {
            if (!x.w) continue;
            const off = Math.abs(Math.log(x.h / x.w / ratio));
            if (off < 0.07 && (!best || off < best.off)) best = { p: x, off };
        }
        p = best ? best.p : { id: "own", w: 210, h: 210 * ratio };
    }
    return landscape ? { id: p.id, w: p.h, h: p.w } : { id: p.id, w: p.w, h: p.h };
}

/**
 * Width ÷ height of the real page. A tilted phone makes the far side look shorter, so side lengths alone are off by
 * 5–15 %. With the photo's centre known, the camera's focal length and the page's true shape follow from the 4 corners
 * (Zhang & He, "Whiteboard scanning", 2007). Falls back to the side lengths when the photo is taken straight on.
 */
function trueShape(q, W, H) {
    const [tl, tr, br, bl] = q;
    const top = Math.hypot(tr.x - tl.x, tr.y - tl.y);
    const bottom = Math.hypot(br.x - bl.x, br.y - bl.y);
    const left = Math.hypot(bl.x - tl.x, bl.y - tl.y);
    const right = Math.hypot(br.x - tr.x, br.y - tr.y);
    const simple = (top + bottom) / Math.max(1, left + right);
    if (!W || !H) return simple;
    const u0 = W / 2;
    const v0 = H / 2;
    const P = (p) => [p.x - u0, p.y - v0, 1];
    const m1 = P(tl);
    const m2 = P(tr);
    const m3 = P(bl);
    const m4 = P(br);
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const k2 = dot(cross(m1, m4), m3) / dot(cross(m2, m4), m3);
    const k3 = dot(cross(m1, m4), m2) / dot(cross(m3, m4), m2);
    const n2 = [k2 * m2[0] - m1[0], k2 * m2[1] - m1[1], k2 * m2[2] - m1[2]];
    const n3 = [k3 * m3[0] - m1[0], k3 * m3[1] - m1[1], k3 * m3[2] - m1[2]];
    // straight on (no vanishing point): the simple shape is right
    if (Math.abs(n2[2]) < 1e-3 || Math.abs(n3[2]) < 1e-3) return simple;
    const f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
    // a believable phone focal length: 0.5–3 × the photo's long side
    const long = Math.max(W, H);
    if (!(f2 > (0.5 * long) ** 2 && f2 < (3 * long) ** 2)) return simple;
    const a2 = (n2[0] ** 2 + n2[1] ** 2) / f2 + n2[2] ** 2;
    const a3 = (n3[0] ** 2 + n3[1] ** 2) / f2 + n3[2] ** 2;
    const r = Math.sqrt(a2 / a3);
    return Number.isFinite(r) && r > 0.2 && r < 5 ? r : simple;
}

// ───────────────────────────── finding the page ─────────────────────────────

/**
 * Find the page (light paper) in a phone photo.
 * Small copy (≤ 640 px) → paper colour from the bright middle of the photo → pixels of that colour (light, same tint;
 * a shadow on the paper only darkens it) → the connected area around the middle (text closed over) → its outline →
 * the 4-sided shape that covers most of it → each side re-fitted to the outline points along it (a folded corner or a
 * finger does not pull a side) → corners.
 * @returns {{ corners: Pt[], found: boolean }} top-left, top-right, bottom-right, bottom-left in photo pixels
 */
export function findPage(px, W, H) {
    const whole = [
        { x: W * 0.04, y: H * 0.04 },
        { x: W * 0.96, y: H * 0.04 },
        { x: W * 0.96, y: H * 0.96 },
        { x: W * 0.04, y: H * 0.96 },
    ];
    const s = Math.max(1, Math.max(W, H) / 640);
    const w = Math.max(8, Math.round(W / s));
    const h = Math.max(8, Math.round(H / s));
    const n = w * h;
    const R = new Float32Array(n);
    const G = new Float32Array(n);
    const B = new Float32Array(n);
    // box-average down
    for (let y = 0; y < h; y++) {
        const y0 = Math.floor(y * s);
        const y1 = Math.max(y0 + 1, Math.min(H, Math.floor((y + 1) * s)));
        for (let x = 0; x < w; x++) {
            const x0 = Math.floor(x * s);
            const x1 = Math.max(x0 + 1, Math.min(W, Math.floor((x + 1) * s)));
            let r = 0,
                g = 0,
                b = 0,
                k = 0;
            for (let yy = y0; yy < y1; yy++)
                for (let xx = x0; xx < x1; xx++) {
                    const j = (yy * W + xx) * 4;
                    r += px[j];
                    g += px[j + 1];
                    b += px[j + 2];
                    k++;
                }
            const i = y * w + x;
            R[i] = r / k;
            G[i] = g / k;
            B[i] = b / k;
        }
    }
    const L = new Float32Array(n);
    for (let i = 0; i < n; i++) L[i] = 0.299 * R[i] + 0.587 * G[i] + 0.114 * B[i];

    // paper colour: the brightest half of the middle 40 % of the photo
    const mid = [];
    for (let y = Math.round(h * 0.3); y < h * 0.7; y++) for (let x = Math.round(w * 0.3); x < w * 0.7; x++) mid.push(y * w + x);
    mid.sort((a, b) => L[b] - L[a]);
    const ref = mid.slice(0, Math.max(10, Math.round(mid.length * 0.5)));
    let mL = 0,
        mr = 0,
        mg = 0,
        mb = 0;
    for (const i of ref) {
        mL += L[i];
        mr += R[i] / (L[i] + 1);
        mg += G[i] / (L[i] + 1);
        mb += B[i] / (L[i] + 1);
    }
    mL /= ref.length;
    mr /= ref.length;
    mg /= ref.length;
    mb /= ref.length;
    if (mL < 70) return { corners: whole, found: false };

    // how much the paper's own tint varies (light falloff, shadows) → the tint limit (0.03–0.07): a white table, glass
    // or a second sheet of another white is usually 0.06+ away from this paper
    const tintOf = (i) => {
        const l = L[i] + 1;
        return Math.hypot(R[i] / l - mr, G[i] / l - mg, B[i] / l - mb);
    };
    const spread = ref.map(tintOf).sort((a, b) => a - b);
    const limit = clamp(spread[Math.floor(spread.length * 0.9)] * 3, 0.03, 0.07);
    // paper-like: light enough (shadows allowed down to 55 % of the paper) and the same tint
    const paper = new Uint8Array(n);
    // (a shadow also shifts the tint a little — bluish / grey — so darker paper gets more room)
    for (let i = 0; i < n; i++) {
        if (L[i] < mL * 0.5) continue;
        const dark = clamp(1 - L[i] / mL, 0, 0.5);
        if (tintOf(i) < limit * (1 + 3 * dark)) paper[i] = 1;
    }
    // close over text and lines (dilate then erode)
    const r = Math.max(2, Math.round(Math.min(w, h) * 0.012));
    const closed = erode(dilate(paper, w, h, r), w, h, r);
    // the connected area holding the middle
    const comp = componentAt(closed, w, h);
    if (!comp) return { corners: whole, found: false };
    let area = 0;
    for (let i = 0; i < n; i++) area += comp[i];
    if (area < n * 0.12) return { corners: whole, found: false };

    // outline points → hull → biggest 4-sided shape
    const edge = [];
    for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
            const i = y * w + x;
            if (!comp[i]) continue;
            if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || !comp[i - 1] || !comp[i + 1] || !comp[i - w] || !comp[i + w])
                edge.push({ x: x + 0.5, y: y + 0.5 });
        }
    const hull = convexHull(edge);
    if (hull.length < 4) return { corners: whole, found: false };
    let quad = biggestQuad(simplify(hull, 48));
    if (!quad) return { corners: whole, found: false };
    quad = fitSides(quad, closed, L, mL, w, h) ?? quad;

    // a hair inside the edge (1.2 %): no line of table along the scan's border
    const qx = quad.reduce((a, p) => a + p.x, 0) / 4;
    const qy = quad.reduce((a, p) => a + p.y, 0) / 4;
    quad = quad.map((p) => ({ x: p.x + (qx - p.x) * 0.012, y: p.y + (qy - p.y) * 0.012 }));
    const corners = orderQuad(quad.map((p) => ({ x: clamp(p.x * s, 0, W), y: clamp(p.y * s, 0, H) })));
    const qa = polyArea(corners);
    const found =
        qa > W * H * 0.12 && convex(corners) && corners.every((p, k) => angleAt(corners, k) > 50 && angleAt(corners, k) < 130);
    return { corners: found ? corners : whole, found };
}

function dilate(m, w, h, r) {
    return morph(m, w, h, r, 1);
}
function erode(m, w, h, r) {
    return morph(m, w, h, r, 0);
}
/** Square max (on = 1) / min (on = 0) filter, separable. */
function morph(m, w, h, r, on) {
    const tmp = new Uint8Array(w * h);
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        let cnt = 0;
        const row = y * w;
        for (let x = -r; x < w; x++) {
            const add = x + r;
            if (add < w && m[row + add] === on) cnt++;
            const del = x - r - 1;
            if (del >= 0 && m[row + del] === on) cnt--;
            if (x >= 0) tmp[row + x] = cnt > 0 ? on : 1 - on;
        }
    }
    for (let x = 0; x < w; x++) {
        let cnt = 0;
        for (let y = -r; y < h; y++) {
            const add = y + r;
            if (add < h && tmp[add * w + x] === on) cnt++;
            const del = y - r - 1;
            if (del >= 0 && tmp[del * w + x] === on) cnt--;
            if (y >= 0) out[y * w + x] = cnt > 0 ? on : 1 - on;
        }
    }
    return out;
}

/** The connected area (4-neighbours) that holds the most of the photo's middle. */
function componentAt(m, w, h) {
    const label = new Int32Array(w * h);
    let best = 0,
        bestScore = 0,
        next = 0;
    const stack = [];
    for (let i0 = 0; i0 < w * h; i0++) {
        if (!m[i0] || label[i0]) continue;
        next++;
        let score = 0;
        stack.push(i0);
        label[i0] = next;
        while (stack.length) {
            const i = stack.pop();
            const x = i % w;
            const y = (i / w) | 0;
            // middle pixels count most, the photo's border a little
            const dx = Math.abs(x / w - 0.5);
            const dy = Math.abs(y / h - 0.5);
            score += dx < 0.2 && dy < 0.2 ? 4 : 1;
            if (x > 0 && m[i - 1] && !label[i - 1]) ((label[i - 1] = next), stack.push(i - 1));
            if (x < w - 1 && m[i + 1] && !label[i + 1]) ((label[i + 1] = next), stack.push(i + 1));
            if (y > 0 && m[i - w] && !label[i - w]) ((label[i - w] = next), stack.push(i - w));
            if (y < h - 1 && m[i + w] && !label[i + w]) ((label[i + w] = next), stack.push(i + w));
        }
        if (score > bestScore) ((bestScore = score), (best = next));
    }
    if (!best) return null;
    const out = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) out[i] = label[i] === best ? 1 : 0;
    return out;
}

function convexHull(pts) {
    const p = pts.slice().sort((a, b) => a.x - b.x || a.y - b.y);
    if (p.length < 3) return p;
    const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const lower = [];
    for (const q of p) {
        while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
        lower.push(q);
    }
    const upper = [];
    for (let i = p.length - 1; i >= 0; i--) {
        const q = p[i];
        while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
        upper.push(q);
    }
    upper.pop();
    lower.pop();
    return lower.concat(upper);
}

/** Keep at most `max` hull points (drop the ones whose removal loses the least area). */
function simplify(hull, max) {
    const h = hull.slice();
    while (h.length > max) {
        let worst = 0,
            loss = Infinity;
        for (let i = 0; i < h.length; i++) {
            const a = h[(i - 1 + h.length) % h.length];
            const b = h[i];
            const c = h[(i + 1) % h.length];
            const l = Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
            if (l < loss) ((loss = l), (worst = i));
        }
        h.splice(worst, 1);
    }
    return h;
}

/** The 4 hull points with the largest area (hull ≤ 48 points → ≤ 200 k tries). */
function biggestQuad(h) {
    const n = h.length;
    if (n < 4) return null;
    let best = null,
        bestA = 0;
    for (let a = 0; a < n; a++)
        for (let b = a + 1; b < n; b++)
            for (let c = b + 1; c < n; c++)
                for (let d = c + 1; d < n; d++) {
                    const q = [h[a], h[b], h[c], h[d]];
                    const A = polyArea(q);
                    if (A > bestA) ((bestA = A), (best = q));
                }
    return best;
}

/**
 * Each side moved onto the real page edge: lines near the first guess (each end shifted up to ±12 % of the photo) are
 * tried, and the one with paper on its inner side and none on its outer side (plus a brightness step) along the middle
 * 70 % of its length wins — so a corner that leaks into a white table or a second sheet, a folded corner or a finger
 * does not pull the side. Corners = where neighbouring sides cross.
 */
function fitSides(q, P, L, mL, w, h) {
    const T = Math.round(Math.min(w, h) * 0.12);
    const step = Math.max(1, Math.round(T / 30));
    const cx = q.reduce((a, p) => a + p.x, 0) / 4;
    const cy = q.reduce((a, p) => a + p.y, 0) / 4;
    const at = (m, x, y) => {
        const xi = x | 0;
        const yi = y | 0;
        return xi < 0 || yi < 0 || xi >= w || yi >= h ? NaN : m[yi * w + xi];
    };
    const lines = [];
    for (let k = 0; k < 4; k++) {
        const a = q[k];
        const b = q[(k + 1) % 4];
        const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const ux = (b.x - a.x) / len;
        const uy = (b.y - a.y) / len;
        // outward normal
        let nx = uy,
            ny = -ux;
        const mx = (a.x + b.x) / 2 - cx;
        const my = (a.y + b.y) / 2 - cy;
        if (mx * nx + my * ny < 0) {
            nx = -nx;
            ny = -ny;
        }
        const samples = Math.max(20, Math.round(len / 2));
        let best = null;
        for (let d0 = -T; d0 <= T; d0 += step)
            for (let d1 = -T; d1 <= T; d1 += step) {
                const p0 = { x: a.x + nx * d0, y: a.y + ny * d0 };
                const p1 = { x: b.x + nx * d1, y: b.y + ny * d1 };
                let score = 0;
                for (let i = 0; i < samples; i++) {
                    const t = 0.15 + (0.7 * i) / (samples - 1);
                    const x = p0.x + (p1.x - p0.x) * t;
                    const y = p0.y + (p1.y - p0.y) * t;
                    const pin = at(P, x - nx * 2, y - ny * 2);
                    const pout = at(P, x + nx * 2, y + ny * 2);
                    // beyond the photo's edge nothing is known: the photo's own border is never taken for the page edge
                    if (Number.isNaN(pin) || Number.isNaN(pout)) continue;
                    const lin = at(L, x - nx * 2, y - ny * 2);
                    const lout = at(L, x + nx * 2, y + ny * 2);
                    score += pin - pout + (0.5 * Math.abs(lin - lout)) / mL;
                }
                // a little preference for the bigger page (a line of print inside the page is not its edge)
                score = score / samples + 0.0004 * (d0 + d1);
                if (!best || score > best.score) best = { score, p0, p1 };
            }
        // no clear edge (the page runs out of the photo here): keep the first guess for this side
        if (!best || best.score < 0.25) best = { p0: a, p1: b };
        const dx = best.p1.x - best.p0.x;
        const dy = best.p1.y - best.p0.y;
        const l = Math.hypot(dx, dy) || 1;
        lines.push({ x: best.p0.x, y: best.p0.y, dx: dx / l, dy: dy / l });
    }
    const out = [];
    for (let k = 0; k < 4; k++) {
        const p = crossLines(lines[(k + 3) % 4], lines[k]);
        if (!p) return null;
        out.push(p);
    }
    return out;
}

/** Line through points: centre (x, y), direction (dx, dy), normal (nx, ny). */
function fitLine(pts) {
    let mx = 0,
        my = 0;
    for (const p of pts) ((mx += p.x), (my += p.y));
    mx /= pts.length;
    my /= pts.length;
    let sxx = 0,
        syy = 0,
        sxy = 0;
    for (const p of pts) {
        const dx = p.x - mx;
        const dy = p.y - my;
        sxx += dx * dx;
        syy += dy * dy;
        sxy += dx * dy;
    }
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const dx = Math.cos(th);
    const dy = Math.sin(th);
    return { x: mx, y: my, dx, dy, nx: -dy, ny: dx };
}

function crossLines(l1, l2) {
    const det = l1.dx * l2.dy - l1.dy * l2.dx;
    if (Math.abs(det) < 1e-6) return null;
    const t = ((l2.x - l1.x) * l2.dy - (l2.y - l1.y) * l2.dx) / det;
    return { x: l1.x + l1.dx * t, y: l1.y + l1.dy * t };
}

function polyArea(q) {
    let a = 0;
    for (let i = 0; i < q.length; i++) {
        const p = q[i];
        const r = q[(i + 1) % q.length];
        a += p.x * r.y - r.x * p.y;
    }
    return Math.abs(a) / 2;
}

function convex(q) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
        const a = q[i];
        const b = q[(i + 1) % 4];
        const c = q[(i + 2) % 4];
        const z = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
        const s = Math.sign(z);
        if (!s) continue;
        if (sign && s !== sign) return false;
        sign = s;
    }
    return true;
}

function angleAt(q, k) {
    const p = q[k];
    const a = q[(k + 3) % 4];
    const b = q[(k + 1) % 4];
    const v1 = Math.atan2(a.y - p.y, a.x - p.x);
    const v2 = Math.atan2(b.y - p.y, b.x - p.x);
    let d = Math.abs(v1 - v2) * (180 / Math.PI);
    if (d > 180) d = 360 - d;
    return d;
}

/** Top-left, top-right, bottom-right, bottom-left. */
export function orderQuad(q) {
    const cx = q.reduce((s, p) => s + p.x, 0) / 4;
    const cy = q.reduce((s, p) => s + p.y, 0) / 4;
    const sorted = q.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    let start = 0;
    for (let i = 1; i < 4; i++) if (sorted[i].x + sorted[i].y < sorted[start].x + sorted[start].y) start = i;
    return [0, 1, 2, 3].map((k) => sorted[(start + k) % 4]);
}

// ───────────────────────────── flattening ─────────────────────────────

/**
 * The area between 4 corners (TL, TR, BR, BL) → a flat w × h page. Bicubic (Catmull-Rom) sampling keeps small letters
 * sharp; when the page is made smaller than the photo, a small blur first stops jagged lines.
 * @returns {Uint8ClampedArray} RGBA w × h
 */
export function warpPage(px, W, H, corners, w, h) {
    const Hm = homography(
        [
            { x: 0, y: 0 },
            { x: w, y: 0 },
            { x: w, y: h },
            { x: 0, y: h },
        ],
        corners,
    );
    const out = new Uint8ClampedArray(w * h * 4);
    const wx = new Float32Array(4);
    const wy = new Float32Array(4);
    const cub = (t, o) => {
        const t2 = t * t;
        const t3 = t2 * t;
        o[0] = -0.5 * t3 + t2 - 0.5 * t;
        o[1] = 1.5 * t3 - 2.5 * t2 + 1;
        o[2] = -1.5 * t3 + 2 * t2 + 0.5 * t;
        o[3] = 0.5 * t3 - 0.5 * t2;
    };
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const fx = x + 0.5;
            const fy = y + 0.5;
            const z = Hm[6] * fx + Hm[7] * fy + 1;
            const sx = (Hm[0] * fx + Hm[1] * fy + Hm[2]) / z - 0.5;
            const sy = (Hm[3] * fx + Hm[4] * fy + Hm[5]) / z - 0.5;
            const ix = Math.floor(sx);
            const iy = Math.floor(sy);
            cub(sx - ix, wx);
            cub(sy - iy, wy);
            let r = 0,
                g = 0,
                b = 0;
            for (let m = 0; m < 4; m++) {
                const yy = clamp(iy - 1 + m, 0, H - 1) * W;
                let rr = 0,
                    gg = 0,
                    bb = 0;
                for (let k = 0; k < 4; k++) {
                    const j = (yy + clamp(ix - 1 + k, 0, W - 1)) * 4;
                    rr += px[j] * wx[k];
                    gg += px[j + 1] * wx[k];
                    bb += px[j + 2] * wx[k];
                }
                r += rr * wy[m];
                g += gg * wy[m];
                b += bb * wy[m];
            }
            const o = (y * w + x) * 4;
            out[o] = r;
            out[o + 1] = g;
            out[o + 2] = b;
            out[o + 3] = 255;
        }
    }
    return out;
}

/** 3×3 projective map (last entry 1) taking 4 points `from` onto `to`. */
function homography(from, to) {
    const A = [];
    for (let i = 0; i < 4; i++) {
        const { x, y } = from[i];
        const { x: u, y: v } = to[i];
        A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
        A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
    }
    const n = 8;
    for (let c = 0; c < n; c++) {
        let p = c;
        for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
        [A[c], A[p]] = [A[p], A[c]];
        const div = A[c][c] || 1e-12;
        for (let k = c; k <= n; k++) A[c][k] /= div;
        for (let r = 0; r < n; r++) {
            if (r === c) continue;
            const f = A[r][c];
            if (f) for (let k = c; k <= n; k++) A[r][k] -= f * A[c][k];
        }
    }
    return A.map((row) => row[n]);
}

// ───────────────────────────── the scan look ─────────────────────────────

export const scanModes = [
    { id: "magic", label: "Magic colour", hint: "White paper, dark text, colours kept — best for most pages" },
    { id: "clean", label: "Soft colour", hint: "Whiter paper, everything else as photographed" },
    { id: "grey", label: "Grey", hint: "No colour, clean white paper" },
    { id: "bw", label: "Black & white", hint: "Pure black text on white — smallest, sharpest for text-only pages" },
    { id: "original", label: "Original", hint: "Only straightened" },
];

/**
 * The scan look. The paper's own light (shadows, folds, a pink or grey tint) is measured on a coarse grid — in each cell
 * the colour of its lightest tenth, i.e. the paper between the letters; cells much darker than the paper around them
 * (a picture, a big logo) are filled from their neighbours — smoothed, and every pixel is divided by it: the paper turns
 * an even white and keeps nothing of the shadow. Then levels (text dark), a little more colour (stamps, logos, signatures
 * in blue ink), and a sharpening pass.
 * @param {{ strength?: number }} opts  strength 0–1 (text darkness / contrast), default 0.5
 * @returns {Uint8ClampedArray} RGBA (a new array)
 */
export function cleanPage(px, w, h, mode = "magic", { strength = 0.5 } = {}) {
    const n = w * h;
    const out = new Uint8ClampedArray(px.length);
    if (mode === "original") {
        sharpenInto(px, out, w, h, 0.35);
        return out;
    }
    const bg = paperLight(px, w, h);
    const st = clamp(strength, 0, 1);
    // normalised colour (paper = 1)
    const N = new Float32Array(n * 3);
    const lum = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const j = i * 4;
        const r = px[j] / bg[i * 3];
        const g = px[j + 1] / bg[i * 3 + 1];
        const b = px[j + 2] / bg[i * 3 + 2];
        N[i * 3] = r;
        N[i * 3 + 1] = g;
        N[i * 3 + 2] = b;
        lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    }
    // White text a phone writes on its photos ("HONOR 400", "Shot on …", a date) is far brighter than the paper (≈ 1.4
    // here; paper between letters reaches 1.1 at most) and comes in solid strokes — it and its thin dark shadow are made
    // paper white.
    {
        const bright = new Float32Array(n);
        let any = false;
        for (let i = 0; i < n; i++)
            if (lum[i] > 1.22) {
                bright[i] = 1;
                any = true;
            }
        if (any) {
            const r = Math.max(2, Math.round(Math.max(w, h) / 450));
            const dense = boxBlur(bright, w, h, r);
            const core = new Float32Array(n);
            for (let i = 0; i < n; i++) core[i] = dense[i] > 0.3 ? 1 : 0;
            const near = boxBlur(core, w, h, r * 2);
            for (let i = 0; i < n; i++)
                if (near[i] > 0.01) {
                    lum[i] = 1;
                    N[i * 3] = N[i * 3 + 1] = N[i * 3 + 2] = 1;
                }
        }
    }
    // Thin print that stands out from the paper right around it (washed-out letters, fine lines of a stamp design) is
    // deepened: a pixel darker than its surroundings (≈ 4 px at 200 DPI) by d gets 1.5–3 × d darker. Soft, wide things —
    // show-through from the back, fold lines, shadows — barely differ from their surroundings at that size and stay light.
    if (mode !== "clean") {
        const r = Math.max(2, Math.round(Math.max(w, h) / 700));
        const near = boxBlur(boxBlur(lum, w, h, r), w, h, r);
        const amount = 1.5 + 1.5 * st;
        for (let i = 0; i < n; i++) {
            const d = near[i] - lum[i];
            if (d > 0.015) {
                const k = 1 - (amount * (d - 0.015)) / Math.max(0.05, lum[i]);
                const f = Math.max(0.05, k);
                lum[i] *= f;
                N[i * 3] *= f;
                N[i * 3 + 1] *= f;
                N[i * 3 + 2] *= f;
            }
        }
    }
    // black point: the darkest 0.3 % of the ink (kept ≤ 0.35 so faint pages are not blown up)
    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) hist[clamp(Math.round(lum[i] * 255), 0, 255)]++;
    let acc = 0,
        black = 0;
    for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc > n * 0.003) {
            black = v / 255;
            break;
        }
    }
    black = Math.min(0.35, black);
    // Scanner curve (paper = 1 after the division above). Paper is 0.95+, faint show-through from the back and fold lines
    // 0.85–0.92, washed-out print 0.6–0.8, normal print below 0.5. Everything from `hi` up → white; from `lo` down → black;
    // between, an S-curve, so faint letters come out dark and bold (like CamScanner) instead of grey.
    const soft = mode === "clean";
    const hi = soft ? 0.95 - 0.03 * st : 0.9 - 0.04 * st;
    const lo = soft ? black : Math.max(black, 0.3 + 0.25 * st);
    const k = soft ? 0 : 5 + 5 * st;
    const sig = (v) => 1 / (1 + Math.exp(-k * (v - 0.55)));
    const s0 = sig(0);
    const s1 = sig(1);
    const tone = (v) => {
        const t = clamp((v - lo) / (hi - lo), 0, 1);
        return k ? (sig(t) - s0) / (s1 - s0) : Math.pow(t, 1.2);
    };
    const sat = mode === "magic" ? 1.25 + 0.35 * st : soft ? 1.1 : 0;

    const tmp = new Uint8ClampedArray(px.length);
    for (let i = 0; i < n; i++) {
        const j = i * 4;
        const L = lum[i];
        const T = tone(L);
        if (mode === "bw") {
            // soft threshold = smooth letter edges, no grey haze
            const t0 = 0.5 + 0.12 * (1 - st);
            const v = smooth(t0 - 0.1, t0 + 0.08, T) * 255;
            tmp[j] = tmp[j + 1] = tmp[j + 2] = v;
        } else if (mode === "grey") {
            tmp[j] = tmp[j + 1] = tmp[j + 2] = T * 255;
        } else {
            // colour: tone the brightness, keep (and lift) the colour around it
            const k = L > 1e-4 ? T / L : 0;
            for (let c = 0; c < 3; c++) {
                const v = N[i * 3 + c] * k;
                tmp[j + c] = clamp(T + (v - T) * sat, 0, 1) * 255;
            }
        }
        tmp[j + 3] = 255;
    }
    if (mode === "bw") return tmp;
    sharpenInto(tmp, out, w, h, 0.45 + 0.35 * st);
    return out;
}

/** Box blur (radius r, both directions) of a float image. */
function boxBlur(a, w, h, r) {
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        let acc = 0;
        const row = y * w;
        for (let x = -r; x < w; x++) {
            if (x + r < w) acc += a[row + x + r];
            if (x - r - 1 >= 0) acc -= a[row + x - r - 1];
            if (x >= 0) tmp[row + x] = acc / (Math.min(w - 1, x + r) - Math.max(0, x - r) + 1);
        }
    }
    for (let x = 0; x < w; x++) {
        let acc = 0;
        for (let y = -r; y < h; y++) {
            if (y + r < h) acc += tmp[(y + r) * w + x];
            if (y - r - 1 >= 0) acc -= tmp[(y - r - 1) * w + x];
            if (y >= 0) out[y * w + x] = acc / (Math.min(h - 1, y + r) - Math.max(0, y - r) + 1);
        }
    }
    return out;
}

/**
 * The paper's colour at every pixel (RGB floats, ≥ 1), from a grid of cells ≈ 1/40 of the page.
 * @returns {Float32Array} n × 3
 */
function paperLight(px, w, h) {
    const cs = Math.max(8, Math.round(Math.max(w, h) / 48));
    const gw = Math.ceil(w / cs);
    const gh = Math.ceil(h / cs);
    const gn = gw * gh;
    const cell = new Float32Array(gn * 3);
    const cl = new Float32Array(gn);
    const hist = new Uint32Array(256);
    for (let gy = 0; gy < gh; gy++)
        for (let gx = 0; gx < gw; gx++) {
            hist.fill(0);
            const x0 = gx * cs;
            const y0 = gy * cs;
            const x1 = Math.min(w, x0 + cs);
            const y1 = Math.min(h, y0 + cs);
            let cnt = 0;
            for (let y = y0; y < y1; y++)
                for (let x = x0; x < x1; x++) {
                    const j = (y * w + x) * 4;
                    hist[(px[j] * 77 + px[j + 1] * 150 + px[j + 2] * 29) >> 8]++;
                    cnt++;
                }
            // the 15–40 % lightest: the paper between the letters. Not the very lightest — glare, and white text a phone
            // writes on its photos ("HONOR 400", date stamps), which would make the paper around it look grey
            let a = 0,
                hi = 255,
                lo = 0;
            for (let v = 255; v >= 0; v--) {
                a += hist[v];
                if (a > cnt * 0.15 && hi === 255) hi = v;
                if (a > cnt * 0.4) {
                    lo = v;
                    break;
                }
            }
            let r = 0,
                g = 0,
                b = 0,
                k = 0;
            for (let y = y0; y < y1; y++)
                for (let x = x0; x < x1; x++) {
                    const j = (y * w + x) * 4;
                    const l = (px[j] * 77 + px[j + 1] * 150 + px[j + 2] * 29) >> 8;
                    if (l < lo || l > hi) continue;
                    r += px[j];
                    g += px[j + 1];
                    b += px[j + 2];
                    k++;
                }
            const i = gy * gw + gx;
            if (!k) k = 1;
            cell[i * 3] = r / k;
            cell[i * 3 + 1] = g / k;
            cell[i * 3 + 2] = b / k;
            cl[i] = (0.299 * r + 0.587 * g + 0.114 * b) / k;
        }
    // cells much darker than the paper around them are not paper (a photo, a dark logo, a printed band): left out and
    // filled from their neighbours, so the picture keeps its own darkness
    const ok = new Uint8Array(gn);
    const R = 4;
    const nb = [];
    for (let gy = 0; gy < gh; gy++)
        for (let gx = 0; gx < gw; gx++) {
            nb.length = 0;
            for (let y = Math.max(0, gy - R); y <= Math.min(gh - 1, gy + R); y++)
                for (let x = Math.max(0, gx - R); x <= Math.min(gw - 1, gx + R); x++) nb.push(cl[y * gw + x]);
            nb.sort((a, b) => a - b);
            const upper = nb[Math.floor(nb.length * 0.75)];
            // (a shadow on the paper is rarely below 74 % — it stays paper and is taken out; a printed band or picture is)
            ok[gy * gw + gx] = cl[gy * gw + gx] > upper * 0.74 ? 1 : 0;
        }
    // fill the left-out cells from known neighbours, ring by ring
    let left = 0;
    for (let i = 0; i < gn; i++) if (!ok[i]) left++;
    for (let pass = 0; left > 0 && pass < gw + gh; pass++) {
        const add = [];
        for (let gy = 0; gy < gh; gy++)
            for (let gx = 0; gx < gw; gx++) {
                const i = gy * gw + gx;
                if (ok[i]) continue;
                let r = 0,
                    g = 0,
                    b = 0,
                    k = 0;
                for (let y = Math.max(0, gy - 1); y <= Math.min(gh - 1, gy + 1); y++)
                    for (let x = Math.max(0, gx - 1); x <= Math.min(gw - 1, gx + 1); x++) {
                        const q = y * gw + x;
                        if (!ok[q]) continue;
                        r += cell[q * 3];
                        g += cell[q * 3 + 1];
                        b += cell[q * 3 + 2];
                        k++;
                    }
                if (k) add.push([i, r / k, g / k, b / k]);
            }
        if (!add.length) break;
        for (const [i, r, g, b] of add) {
            cell[i * 3] = r;
            cell[i * 3 + 1] = g;
            cell[i * 3 + 2] = b;
            ok[i] = 1;
            left--;
        }
    }
    // smooth the grid (3 × 3 box, twice)
    for (let pass = 0; pass < 2; pass++) {
        const c2 = new Float32Array(cell);
        for (let gy = 0; gy < gh; gy++)
            for (let gx = 0; gx < gw; gx++) {
                let r = 0,
                    g = 0,
                    b = 0,
                    k = 0;
                for (let y = Math.max(0, gy - 1); y <= Math.min(gh - 1, gy + 1); y++)
                    for (let x = Math.max(0, gx - 1); x <= Math.min(gw - 1, gx + 1); x++) {
                        const q = (y * gw + x) * 3;
                        r += cell[q];
                        g += cell[q + 1];
                        b += cell[q + 2];
                        k++;
                    }
                const q = (gy * gw + gx) * 3;
                c2[q] = r / k;
                c2[q + 1] = g / k;
                c2[q + 2] = b / k;
            }
        cell.set(c2);
    }
    // up to every pixel (bilinear between cell centres)
    const out = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) {
        const fy = clamp((y + 0.5) / cs - 0.5, 0, gh - 1);
        const y0 = Math.floor(fy);
        const y1 = Math.min(gh - 1, y0 + 1);
        const ay = fy - y0;
        for (let x = 0; x < w; x++) {
            const fx = clamp((x + 0.5) / cs - 0.5, 0, gw - 1);
            const x0 = Math.floor(fx);
            const x1 = Math.min(gw - 1, x0 + 1);
            const ax = fx - x0;
            const o = (y * w + x) * 3;
            for (let c = 0; c < 3; c++) {
                const t = cell[(y0 * gw + x0) * 3 + c] * (1 - ax) + cell[(y0 * gw + x1) * 3 + c] * ax;
                const b = cell[(y1 * gw + x0) * 3 + c] * (1 - ax) + cell[(y1 * gw + x1) * 3 + c] * ax;
                out[o + c] = Math.max(1, t * (1 - ay) + b * ay);
            }
        }
    }
    return out;
}

/** Unsharp mask (3 × 3 blur), amount 0–1. */
function sharpenInto(src, out, w, h, amount) {
    for (let y = 0; y < h; y++) {
        const ym = Math.max(0, y - 1) * w;
        const yc = y * w;
        const yp = Math.min(h - 1, y + 1) * w;
        for (let x = 0; x < w; x++) {
            const xm = Math.max(0, x - 1);
            const xp = Math.min(w - 1, x + 1);
            const j = (yc + x) * 4;
            for (let c = 0; c < 3; c++) {
                const blur =
                    (src[(ym + xm) * 4 + c] +
                        2 * src[(ym + x) * 4 + c] +
                        src[(ym + xp) * 4 + c] +
                        2 * src[(yc + xm) * 4 + c] +
                        4 * src[j + c] +
                        2 * src[(yc + xp) * 4 + c] +
                        src[(yp + xm) * 4 + c] +
                        2 * src[(yp + x) * 4 + c] +
                        src[(yp + xp) * 4 + c]) /
                    16;
                out[j + c] = src[j + c] + (src[j + c] - blur) * amount * 1.6;
            }
            out[j + 3] = 255;
        }
    }
}

/** Turn RGBA a quarter (dir 1 = clockwise, −1 = anticlockwise) or half (2). Returns { px, w, h }. */
export function turnPixels(px, w, h, dir) {
    if (dir === 2 || dir === -2) {
        const out = new Uint8ClampedArray(px.length);
        const n = w * h;
        for (let i = 0; i < n; i++) {
            const j = (n - 1 - i) * 4;
            out[i * 4] = px[j];
            out[i * 4 + 1] = px[j + 1];
            out[i * 4 + 2] = px[j + 2];
            out[i * 4 + 3] = px[j + 3];
        }
        return { px: out, w, h };
    }
    const out = new Uint8ClampedArray(px.length);
    for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
            const j = (y * w + x) * 4;
            const nx = dir > 0 ? h - 1 - y : y;
            const ny = dir > 0 ? x : w - 1 - x;
            const o = (ny * h + nx) * 4;
            out[o] = px[j];
            out[o + 1] = px[j + 1];
            out[o + 2] = px[j + 2];
            out[o + 3] = px[j + 3];
        }
    return { px: out, w: h, h: w };
}