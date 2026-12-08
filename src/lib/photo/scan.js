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

    // Two ways to find the page, then the best-scoring shape wins (scoreQuad: are all 4 sides real edges, is the inside
    // paper-like, how big):
    //  1. the paper-coloured area around the middle of the photo (paperQuad — tested on the owner's stamp-paper photos);
    //  2. long straight edges in the photo (edgeQuads), paired into 4-sided shapes — finds a page that is small, off the
    //     middle, on a busy cloth or cardboard, next to other white things, or inside a screenshot.
    // No page edge found: a scan, a PDF page or a screenshot of one (paper all along the picture's border) is the page
    // itself; anything else gets the whole photo for the corners to be dragged.
    const noEdges = () => {
        const Ls = Array.from(L).sort((a, b) => a - b);
        const top = Ls[Math.floor(Ls.length * 0.97)];
        const bw = Math.max(2, Math.round(Math.min(w, h) * 0.02));
        let on = 0,
            cnt = 0;
        for (let y = 0; y < h; y++)
            for (let x = 0; x < w; x++) {
                if (x >= bw && y >= bw && x < w - bw && y < h - bw) continue;
                const i = y * w + x;
                cnt++;
                const mx = Math.max(R[i], G[i], B[i]);
                if (L[i] >= top * 0.85 && (mx - Math.min(R[i], G[i], B[i])) / Math.max(1, mx) < 0.15) on++;
            }
        if (top > 150 && on >= cnt * 0.9)
            return {
                corners: [
                    { x: 0, y: 0 },
                    { x: W, y: 0 },
                    { x: W, y: H },
                    { x: 0, y: H },
                ],
                found: true,
            };
        return { corners: whole, found: false };
    };
    const cands = [];
    const viaPaper = paperQuad(R, G, B, L, w, h);
    if (viaPaper) cands.push({ quad: viaPaper.quad, framed: viaPaper.framed, from: "paper" });
    for (const q of edgeQuads(R, G, B, w, h)) cands.push({ quad: q, framed: false, from: "lines" });
    if (!cands.length) return noEdges();
    const sc = quadScorer(R, G, B, L, w, h);
    let best = null;
    for (const c of cands) {
        c.score = sc.score(c.quad);
        if (!best || c.score > best.score) best = c;
    }
    // the paper area keeps its exact sides unless a shape from the lines is clearly better (≥ 25 % higher): a printed
    // pattern band (the key-pattern frame of an admit card) is busy all through, so lines inside it also look like edges
    const paperC = cands.find((c) => c.from === "paper");
    if (paperC && paperC !== best && paperC.score >= best.score * 0.8) best = paperC;
    let keptPaper = false;
    // a shape from the lines lying inside a paper area that is all paper is something printed on the page (the border of
    // a stamp paper's design, a printed box), not the page: the paper area stays
    if (paperC && best !== paperC && sc.paperShare(paperC.quad) >= 0.9 && sc.strongSides(paperC.quad) >= 2) {
        const cx = paperC.quad.reduce((a, p) => a + p.x, 0) / 4;
        const cy = paperC.quad.reduce((a, p) => a + p.y, 0) / 4;
        const grown = paperC.quad.map((p) => ({ x: cx + (p.x - cx) * 1.08, y: cy + (p.y - cy) * 1.08 }));
        if (best.quad.every((p) => insideQuad(grown, p))) ((best = paperC), (keptPaper = true));
    }
    if (best.score < 0.45 && !keptPaper) {
        // (the paper area as before this check existed, when it is at least plausible)
        if (paperC && paperC.score >= 0.25) best = paperC;
        else return noEdges();
    }
    let quad = best.quad;
    if (best.from === "lines") quad = sc.refine(quad);

    // a hair inside the edge: no line of table along the scan's border (1.2 % for the paper area, 0.6 % for a fitted
    // edge, 0.3 % for a framed page, which has paper there)
    const qx = quad.reduce((a, p) => a + p.x, 0) / 4;
    const qy = quad.reduce((a, p) => a + p.y, 0) / 4;
    const pull = best.framed ? 0.003 : best.from === "lines" ? 0.006 : 0.012;
    quad = quad.map((p) => ({ x: p.x + (qx - p.x) * pull, y: p.y + (qy - p.y) * pull }));
    const corners = orderQuad(quad.map((p) => ({ x: clamp(p.x * s, 0, W), y: clamp(p.y * s, 0, H) })));
    const qa = polyArea(corners);
    const found =
        qa > W * H * 0.03 && convex(corners) && corners.every((p, k) => angleAt(corners, k) > 40 && angleAt(corners, k) < 140);
    return { corners: found ? corners : whole, found };
}

/**
 * The page as the light paper-coloured area around the middle of the photo (see findPage). Works on the small copy.
 * @returns {{ quad: Pt[], framed: boolean } | null}
 */
function paperQuad(R, G, B, L, w, h) {
    const n = w * h;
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
    if (mL < 70) return null;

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
    if (!comp) return null;
    let area = 0;
    for (let i = 0; i < n; i++) area += comp[i];
    if (area < n * 0.12) return null;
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
    if (hull.length < 4) return null;
    let quad = biggestQuad(simplify(hull, 48));
    if (!quad) return null;
    quad = fitSides(quad, closed, L, mL, w, h) ?? quad;
    // a printed frame round the page: the sides move out to its outer edge
    const framed = frameSides(quad, closed, w, h);
    if (framed) quad = framed;

    return { quad, framed: !!framed };
}

/**
 * Page shapes from long straight edges (small copy): colour edges (Sobel on R, G, B after a light blur, the strongest
 * channel) → Hough lines (1°, 1 px; each edge pixel votes only near its own direction, weighed against how busy its
 * neighbourhood is) → the 10 strongest lines that run
 * across (± 45° of level) and the 10 that run up and down, plus the photo's own borders (a page running out of the photo)
 * → every pair across × pair up-down that makes a believable 4-sided shape (convex, ≥ 3 % of the photo, corners at most
 * 5 % outside the photo).
 * @returns {Pt[][]}
 */
function edgeQuads(R, G, B, w, h) {
    const n = w * h;
    const blur3 = (a) => {
        const o = new Float32Array(n);
        for (let y = 0; y < h; y++)
            for (let x = 0; x < w; x++) {
                let v = 0,
                    k = 0;
                for (let dy = -1; dy <= 1; dy++)
                    for (let dx = -1; dx <= 1; dx++) {
                        const xx = x + dx;
                        const yy = y + dy;
                        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
                        v += a[yy * w + xx];
                        k++;
                    }
                o[y * w + x] = v / k;
            }
        return o;
    };
    const ch = [blur3(R), blur3(G), blur3(B)];
    const mag = new Float32Array(n);
    const ang = new Float32Array(n);
    for (let y = 1; y < h - 1; y++)
        for (let x = 1; x < w - 1; x++) {
            const i = y * w + x;
            let best = 0,
                bx = 0,
                by = 0;
            for (const c of ch) {
                const gx = c[i - w + 1] + 2 * c[i + 1] + c[i + w + 1] - c[i - w - 1] - 2 * c[i - 1] - c[i + w - 1];
                const gy = c[i + w - 1] + 2 * c[i + w] + c[i + w + 1] - c[i - w - 1] - 2 * c[i - w] - c[i - w + 1];
                const m = gx * gx + gy * gy;
                if (m > best) ((best = m), (bx = gx), (by = gy));
            }
            mag[i] = Math.sqrt(best) / (4 * 255);
            ang[i] = Math.atan2(by, bx);
        }
    // faint page edges count too (white paper on a white table ≈ 0.04): the threshold follows the photo's noise
    const sorted = Array.from(mag).sort((a, b) => a - b);
    const T = Math.max(0.015, 3 * sorted[n >> 1]);
    // an edge pixel's vote is weighed against how busy its neighbourhood is: a long lone edge (the page against the
    // table) beats the many short edges of a line of text, a patterned cloth or wood grain
    const busy = new Float32Array(n);
    {
        const tmp = new Float32Array(n);
        const R3 = 3;
        for (let y = 0; y < h; y++) {
            let a = 0;
            for (let x = -R3; x < w; x++) {
                if (x + R3 < w) a += mag[y * w + x + R3];
                if (x - R3 - 1 >= 0) a -= mag[y * w + x - R3 - 1];
                if (x >= 0) tmp[y * w + x] = a;
            }
        }
        for (let x = 0; x < w; x++) {
            let a = 0;
            for (let y = -R3; y < h; y++) {
                if (y + R3 < h) a += tmp[(y + R3) * w + x];
                if (y - R3 - 1 >= 0) a -= tmp[(y - R3 - 1) * w + x];
                if (y >= 0) busy[y * w + x] = a / 49;
            }
        }
    }
    const diag = Math.ceil(Math.hypot(w, h));
    const NT = 180;
    const NR = 2 * diag + 1;
    const acc = new Float32Array(NT * NR);
    const cs = new Float32Array(NT);
    const sn = new Float32Array(NT);
    for (let t = 0; t < NT; t++) ((cs[t] = Math.cos((t * Math.PI) / NT)), (sn[t] = Math.sin((t * Math.PI) / NT)));
    for (let y = 1; y < h - 1; y++)
        for (let x = 1; x < w - 1; x++) {
            const i = y * w + x;
            const m = mag[i];
            if (m < T) continue;
            // the line's normal is the gradient direction (mod 180°)
            const vote = Math.min(3, m / (busy[i] + 0.01));
            let t0 = Math.round((ang[i] * NT) / Math.PI);
            t0 = ((t0 % NT) + NT) % NT;
            for (let dt = -12; dt <= 12; dt++) {
                let t = t0 + dt;
                if (t < 0) t += NT;
                else if (t >= NT) t -= NT;
                const r = Math.round(x * cs[t] + y * sn[t]) + diag;
                acc[t * NR + r] += vote;
            }
        }
    // strongest lines, each with its neighbours (± 4°, ± 5 px) suppressed
    const peaks = [];
    const taken = new Uint8Array(NT * NR);
    const order = [];
    let top = 0;
    for (let i = 0; i < acc.length; i++) if (acc[i] > top) top = acc[i];
    for (let i = 0; i < acc.length; i++) if (acc[i] > top * 0.04) order.push(i);
    order.sort((a, b) => acc[b] - acc[a]);
    for (const i of order) {
        if (peaks.length >= 40) break;
        if (taken[i]) continue;
        const t = (i / NR) | 0;
        const r = (i % NR) - diag;
        peaks.push({ t, r, v: acc[i] });
        for (let dt = -4; dt <= 4; dt++) {
            let tt = t + dt;
            let rr = r;
            if (tt < 0) ((tt += NT), (rr = -rr));
            else if (tt >= NT) ((tt -= NT), (rr = -rr));
            for (let dr = -5; dr <= 5; dr++) {
                const q = rr + dr + diag;
                if (q >= 0 && q < NR) taken[tt * NR + q] = 1;
            }
        }
    }
    const lineOf = (t, r) => {
        const th = (t * Math.PI) / NT;
        const nx = Math.cos(th);
        const ny = Math.sin(th);
        // a point on the line and its direction
        return { x: nx * r, y: ny * r, dx: -ny, dy: nx, t };
    };
    const across = [];
    const updown = [];
    for (const p of peaks) {
        const L = lineOf(p.t, p.r);
        if (Math.abs(p.t - 90) < 45) {
            if (across.length < 10) across.push(L);
        } else if (updown.length < 10) updown.push(L);
    }
    // the photo's borders
    across.push(lineOf(90, 0), lineOf(90, h - 1));
    updown.push(lineOf(0, 0), lineOf(0, w - 1));
    // where a line crosses the middle of the photo, along its normal direction (for spacing pairs)
    const posAcross = (l) => {
        const p = crossLines(l, { x: w / 2, y: 0, dx: 0, dy: 1 });
        return p ? p.y : NaN;
    };
    const posUpdown = (l) => {
        const p = crossLines(l, { x: 0, y: h / 2, dx: 1, dy: 0 });
        return p ? p.x : NaN;
    };
    const pairs = (list, pos, size) => {
        const out = [];
        for (let a = 0; a < list.length; a++)
            for (let b = a + 1; b < list.length; b++) {
                const pa = pos(list[a]);
                const pb = pos(list[b]);
                if (!Number.isFinite(pa) || !Number.isFinite(pb) || Math.abs(pa - pb) < size * 0.1) continue;
                let dt = Math.abs(list[a].t - list[b].t);
                dt = Math.min(dt, 180 - dt);
                if (dt > 30) continue;
                out.push(pa < pb ? [list[a], list[b]] : [list[b], list[a]]);
            }
        return out;
    };
    const hp = pairs(across, posAcross, h);
    const vp = pairs(updown, posUpdown, w);
    const quads = [];
    const mx = w * 0.05;
    const my = h * 0.05;
    for (const [top, bottom] of hp)
        for (const [left, right] of vp) {
            const q = [crossLines(top, left), crossLines(top, right), crossLines(bottom, right), crossLines(bottom, left)];
            if (q.some((p) => !p || p.x < -mx || p.y < -my || p.x > w + mx || p.y > h + my)) continue;
            if (!convex(q) || polyArea(q) < w * h * 0.03) continue;
            quads.push(q.map((p) => ({ x: clamp(p.x, 0, w), y: clamp(p.y, 0, h) })));
        }
    return quads;
}

/**
 * Scores a 4-sided page shape on the small copy (0…1):
 *  - every side: along its middle 80 %, the colour just inside (3–5 px) against just outside — a page edge has paper on
 *    one side and table on the other; a printed line or table border has the same paper on both sides and scores ~0.
 *    Share of points with a clear step (0.025–0.06, by the photo's noise) + a little for its strength; a side lying on (or past) the photo's border
 *    is unknown (0.3). Sides = 0.6 × mean + 0.4 × weakest.
 *  - inside: share of paper-like points (light, not strongly coloured) → × (0.2 + 0.8 × share) — a cardboard sheet or a
 *    photo of a cloth with straight edges is not taken for the page.
 *  - size: × area^0.2 (the bigger of two good shapes — the outer edge of a card rather than its printed frame).
 *  - shape: corners 55–125° are fine, less believable to 35 / 145°.
 * `refine(q)` moves each end of each side up to ±6 px (of the small copy) to the sharpest step.
 */
function quadScorer(R, G, B, L, w, h) {
    const Ls = Array.from(L).sort((a, b) => a - b);
    const Lref = Math.max(60, Ls[Math.floor(Ls.length * 0.97)]);
    // the light's colour from the brightest 5 % (usually the paper): a page under bluish or warm light still counts as
    // paper, a brown cardboard or a coloured cloth does not
    const L95 = Ls[Math.floor(Ls.length * 0.95)];
    let wr = 0,
        wg = 0,
        wb = 0,
        wk = 0;
    for (let i = 0; i < L.length; i++)
        if (L[i] >= L95) ((wr += R[i]), (wg += G[i]), (wb += B[i]), wk++);
    const wl = (0.299 * wr + 0.587 * wg + 0.114 * wb) / Math.max(1, wk);
    const gR = clamp(wl / Math.max(1, wr / Math.max(1, wk)), 0.6, 1.6);
    const gG = clamp(wl / Math.max(1, wg / Math.max(1, wk)), 0.6, 1.6);
    const gB = clamp(wl / Math.max(1, wb / Math.max(1, wk)), 0.6, 1.6);
    const at = (x, y) => {
        const xi = Math.round(x);
        const yi = Math.round(y);
        if (xi < 0 || yi < 0 || xi >= w || yi >= h) return -1;
        return yi * w + xi;
    };
    // colour step across the edge; < 0 = off the photo; the inside must look like paper (light), so the far edge of the
    // shadow under a lifted page, or of a dark mount, is not taken for the page's own edge
    // a clear step: 0.06, or less on a clean photo (white paper on a white table differs by ≈ 0.04), never below 3 × the
    // photo's own noise (median difference of neighbouring pixels)
    const nd = [];
    for (let i = 0; i + 1 < L.length; i += 7) nd.push(Math.abs(L[i + 1] - L[i]) / 255);
    nd.sort((a, b) => a - b);
    const hitAt = clamp(4 * nd[nd.length >> 1], 0.025, 0.06);
    const diffAt = (x, y, nx, ny, a, b) => {
        let ri = 0,
            gi = 0,
            bi = 0,
            ro = 0,
            go = 0,
            bo = 0;
        for (const d of [a, b]) {
            const i = at(x - nx * d, y - ny * d);
            const o = at(x + nx * d, y + ny * d);
            if (i < 0 || o < 0) return -1;
            ri += R[i];
            gi += G[i];
            bi += B[i];
            ro += R[o];
            go += G[o];
            bo += B[o];
        }
        const d = Math.sqrt(((ri - ro) ** 2 + (gi - go) ** 2 + (bi - bo) ** 2) / 3) / 2 / 255;
        const li = (0.299 * ri + 0.587 * gi + 0.114 * bi) / 2;
        const lo = (0.299 * ro + 0.587 * go + 0.114 * bo) / 2;
        // the outside much brighter than the inside is no page edge (a white border round a photo in a screenshot, the
        // white margin of an app); an inside that is not paper-like counts a quarter
        if (lo - li > Lref * 0.25) return 0;
        // further out the same paper again: a printed rule or the border of a printed table, not the page's edge
        // (deep inside against far outside, both clear of a rule)
        const f1 = at(x + nx * 9, y + ny * 9);
        const f2 = at(x + nx * 12, y + ny * 12);
        const e1 = at(x - nx * 9, y - ny * 9);
        const e2 = at(x - nx * 12, y - ny * 12);
        if (f1 >= 0 && f2 >= 0 && e1 >= 0 && e2 >= 0) {
            const fd =
                Math.sqrt(
                    ((R[e1] + R[e2] - R[f1] - R[f2]) ** 2 + (G[e1] + G[e2] - G[f1] - G[f2]) ** 2 + (B[e1] + B[e2] - B[f1] - B[f2]) ** 2) /
                    3,
                ) /
                2 /
                255;
            if (fd < hitAt * 0.8) return 0;
        }
        const mxc = Math.max(ri * gR, gi * gG, bi * gB);
        const mnc = Math.min(ri * gR, gi * gG, bi * gB);
        return li >= Lref * 0.5 && (mxc - mnc) / Math.max(1, mxc) < 0.4 ? d : d * 0.25;
    };
    const sideInfo = (a, b, cx, cy, d1 = 3, d2 = 5) => {
        const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const ux = (b.x - a.x) / len;
        const uy = (b.y - a.y) / len;
        let nx = uy,
            ny = -ux;
        if (((a.x + b.x) / 2 - cx) * nx + ((a.y + b.y) / 2 - cy) * ny < 0) ((nx = -nx), (ny = -ny));
        const m = clamp(Math.round(len / 3), 12, 80);
        let valid = 0,
            hits = 0,
            sum = 0,
            raw = 0;
        for (let k = 0; k < m; k++) {
            const t = 0.1 + (0.8 * k) / (m - 1);
            const d = diffAt(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, nx, ny, d1, d2);
            if (d < 0) continue;
            valid++;
            if (d > hitAt) hits++;
            sum += Math.min(d, 0.25);
            raw += d;
        }
        return { valid, m, hits, sum, raw, nx, ny };
    };
    let lastSides = [];
    const score = (q) => {
        const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4;
        const cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
        const sides = [];
        const isBorder = [];
        let border = 0;
        for (let k = 0; k < 4; k++) {
            const si = sideInfo(q[k], q[(k + 1) % 4], cx, cy);
            isBorder.push(si.valid < si.m * 0.4);
            if (si.valid < si.m * 0.4) (sides.push(0.3), border++);
            else sides.push(0.75 * (si.hits / si.valid) + 0.25 * (si.sum / si.valid / 0.25));
        }
        lastSides = sides.map((v, k) => (isBorder[k] ? -1 : v));
        let sideScore = 0.6 * (sides.reduce((a, b) => a + b, 0) / 4) + 0.4 * Math.min(...sides);
        // only one real edge (3 sides on the photo's border): too little to call it a page — a printed rule in a scan
        if (border >= 3) sideScore *= 0.5;
        // a real side that is mostly no edge at all (text crossing a line here and there): not a page
        const weakest = Math.min(...sides.filter((v, k) => !isBorder[k]), 1);
        if (weakest < 0.5) sideScore *= 0.5;
        const doc = 0.2 + 0.8 * paperShare(q);
        const area = polyArea(q) / (w * h);
        let shape = 1;
        for (let k = 0; k < 4; k++) {
            const A = angleAt(q, k);
            const off = Math.max(0, Math.abs(A - 90) - 35);
            shape *= clamp(1 - off / 20, 0, 1);
        }
        return sideScore * doc * Math.pow(clamp(area, 0, 1), 0.2) * shape;
    };
    // share of paper-like points inside: a 15 × 15 grid between the corners
    const paperShare = (q) => {
        let paperish = 0,
            cnt = 0;
        for (let i = 1; i <= 15; i++)
            for (let j = 1; j <= 15; j++) {
                const u = i / 16;
                const v = j / 16;
                const x = (1 - v) * ((1 - u) * q[0].x + u * q[1].x) + v * ((1 - u) * q[3].x + u * q[2].x);
                const y = (1 - v) * ((1 - u) * q[0].y + u * q[1].y) + v * ((1 - u) * q[3].y + u * q[2].y);
                const p = at(x, y);
                if (p < 0) continue;
                cnt++;
                const mxc = Math.max(R[p] * gR, G[p] * gG, B[p] * gB);
                const mnc = Math.min(R[p] * gR, G[p] * gG, B[p] * gB);
                if (L[p] >= Lref * 0.55 && (mxc - mnc) / Math.max(1, mxc) < 0.4) paperish++;
            }
        return cnt ? paperish / cnt : 0;
    };
    const refine = (q) => {
        const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4;
        const cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
        const lines = [];
        for (let k = 0; k < 4; k++) {
            const a = q[k];
            const b = q[(k + 1) % 4];
            const base = sideInfo(a, b, cx, cy, 1, 2);
            let best = { s: base.valid ? base.raw / base.valid : 0, a, b };
            for (let d0 = -6; d0 <= 6; d0 += 0.5)
                for (let d1 = -6; d1 <= 6; d1 += 0.5) {
                    const a2 = { x: a.x + base.nx * d0, y: a.y + base.ny * d0 };
                    const b2 = { x: b.x + base.nx * d1, y: b.y + base.ny * d1 };
                    const si = sideInfo(a2, b2, cx, cy, 1, 2);
                    if (si.valid < si.m * 0.4) continue;
                    const s = si.raw / si.valid;
                    if (s > best.s + 1e-4) best = { s, a: a2, b: b2 };
                }
            const dx = best.b.x - best.a.x;
            const dy = best.b.y - best.a.y;
            const l = Math.hypot(dx, dy) || 1;
            lines.push({ x: best.a.x, y: best.a.y, dx: dx / l, dy: dy / l });
        }
        const out = [];
        for (let k = 0; k < 4; k++) {
            const p = crossLines(lines[(k + 3) % 4], lines[k]);
            if (!p) return q;
            out.push({ x: clamp(p.x, 0, w), y: clamp(p.y, 0, h) });
        }
        return convex(out) ? out : q;
    };
    return { score, refine, paperShare, strongSides: (q) => (score(q), lastSides.filter((v) => v >= 0.8).length) };
}

/** Is point p inside the convex quad q (any winding)? */
function insideQuad(q, p) {
    let sign = 0;
    for (let k = 0; k < 4; k++) {
        const a = q[k];
        const b = q[(k + 1) % 4];
        const c = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
        if (c === 0) continue;
        if (sign === 0) sign = Math.sign(c);
        else if (Math.sign(c) !== sign) return false;
    }
    return true;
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

/**
 * A page with a printed frame (the pink / red border round an admit card, a certificate's pattern): the plain paper inside
 * the frame is found first and the sides stop at the frame's inner edge. Each side looks outward (up to 10 % of the photo)
 * for a band of print followed by plain paper again — the paper margin outside the frame. Found on 3 or 4 sides → it is a
 * frame: those sides move to its outer edge; a side whose band runs on to the photo's edge moves to the photo's edge. A
 * table or another sheet next to the page shows no band with paper beyond it all round, so plain pages are left alone.
 * @returns {Pt[] | null}
 */
function frameSides(q, P, w, h) {
    const T = Math.round(Math.min(w, h) * 0.1);
    const cx = q.reduce((a, p) => a + p.x, 0) / 4;
    const cy = q.reduce((a, p) => a + p.y, 0) / 4;
    const res = [];
    for (let k = 0; k < 4; k++) {
        const a = q[k];
        const b = q[(k + 1) % 4];
        const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const ux = (b.x - a.x) / len;
        const uy = (b.y - a.y) / len;
        let nx = uy,
            ny = -ux;
        if (((a.x + b.x) / 2 - cx) * nx + ((a.y + b.y) / 2 - cy) * ny < 0) ((nx = -nx), (ny = -ny));
        const samples = Math.max(20, Math.round(len / 2));
        // share of plain paper on the line d px outside the side (middle 70 %), NaN when the line is off the photo
        const prof = [];
        for (let d = 0; d <= T; d++) {
            let on = 0,
                cnt = 0;
            for (let i = 0; i < samples; i++) {
                const t = 0.15 + (0.7 * i) / (samples - 1);
                const x = (a.x + (b.x - a.x) * t + nx * d) | 0;
                const y = (a.y + (b.y - a.y) * t + ny * d) | 0;
                if (x < 0 || y < 0 || x >= w || y >= h) continue;
                cnt++;
                on += P[y * w + x];
            }
            prof.push(cnt > samples * 0.5 ? on / cnt : NaN);
        }
        // the band: from just outside the side, little paper (< 35 %) for ≥ 2 px; then paper (≥ 60 %) for ≥ 2 px
        let d = 1;
        while (d <= T && prof[d] >= 0.35) d++;
        const start = d;
        while (d <= T && prof[d] < 0.35) d++;
        const band = d - start;
        let kind = "none";
        let at = 0;
        // (the frame may sit a little askew to the side: the paper beyond can fade in over a few px)
        let e = d;
        while (e <= Math.min(T, d + 8) && prof[e] < 0.6) e++;
        if (e <= T && (Number.isNaN(prof[e]) || prof[e] >= 0.6)) d = e;
        if (band >= 2 && start <= 4) {
            if (d > T) kind = "none";
            else if (Number.isNaN(prof[d])) ((kind = "edge"), (at = d));
            else if (prof[d] >= 0.6 && (Number.isNaN(prof[d + 1]) || prof[d + 1] >= 0.6)) ((kind = "paper"), (at = d));
        }
        res.push({ kind, at, nx, ny });
    }
    const confirmed = res.filter((r) => r.kind === "paper").length;
    if (confirmed < 3) return null;
    const lines = res.map((r, k) => {
        const a = q[k];
        const b = q[(k + 1) % 4];
        const o = r.kind === "none" ? 0 : r.at;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const l = Math.hypot(dx, dy) || 1;
        return { x: a.x + r.nx * o, y: a.y + r.ny * o, dx: dx / l, dy: dy / l };
    });
    const out = [];
    for (let k = 0; k < 4; k++) {
        const p = crossLines(lines[(k + 3) % 4], lines[k]);
        if (!p) return null;
        out.push({ x: clamp(p.x, 0, w), y: clamp(p.y, 0, h) });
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
    const { bg, plain } = paperLight(px, w, h);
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
    // How soft the print is (a small or blurry photo enlarged to the page): 0 = sharp, 1 = edges ≈ 3.6+ px wide. Soft print
    // is darkened gently and over a wider area — the sharp-photo settings turn its small letters into black blobs.
    const blur = softness(lum, w, h);
    // The photo's grain on the paper (dim light, a cheap camera; lifting a shadow makes it stronger): darkening and the
    // white point stay above it, so grain is not turned into grey speckles.
    const grain = paperGrain(lum, plain, w, h);
    // Second, fine pass for what the coarse grid can't follow — the sharp edge of a shadow (a hand, the phone, a fold):
    // the paper level around every pixel = the light left after closing over the print (the brightest within ≈ 0.8 % of
    // the page, then the darkest of that — letters, lines and QR squares thinner than that disappear; a shadow's edge
    // stays exactly where it is), softened a little. On plain paper, where that level is 55–97 % (a shadow left over),
    // the pixel is lifted by it. Darker areas (a black band, a photo), tinted print and pictures are not touched.
    // Only where the coarse light itself changes fast (along a shadow's edge, within a cell of it): a pale printed band,
    // a grey box or a pale seal elsewhere keeps its tone.
    {
        // (worked out on a half-size copy; the level is smooth, the lift is applied to every pixel)
        const hl = shrink(lum, w, h, 2, true);
        const W2 = hl.w;
        const H2 = hl.h;
        const cs = Math.max(4, Math.round(Math.max(W2, H2) / 48));
        const bl2 = new Float32Array(W2 * H2);
        for (let y = 0; y < H2; y++)
            for (let x = 0; x < W2; x++) {
                const j = (Math.min(h - 1, y * 2) * w + Math.min(w - 1, x * 2)) * 3;
                bl2[y * W2 + x] = 0.299 * bg[j] + 0.587 * bg[j + 1] + 0.114 * bg[j + 2];
            }
        const hs = cs >> 1;
        const fast = new Float32Array(W2 * H2);
        for (let y = 0; y < H2; y++)
            for (let x = 0; x < W2; x++) {
                const i = y * W2 + x;
                const gx = bl2[y * W2 + Math.min(W2 - 1, x + hs)] - bl2[y * W2 + Math.max(0, x - hs)];
                const gy = bl2[Math.min(H2 - 1, y + hs) * W2 + x] - bl2[Math.max(0, y - hs) * W2 + x];
                fast[i] = smooth(0.06, 0.14, Math.hypot(gx, gy) / Math.max(1, bl2[i]));
            }
        const near = maxFilter(fast, W2, H2, cs);
        const rr = Math.max(2, Math.round(Math.max(W2, H2) / 125));
        const level = boxBlur(minFilter(maxFilter(hl.a, W2, H2, rr), W2, H2, rr), W2, H2, Math.max(1, rr >> 2));
        for (let i = 0; i < n; i++) {
            if (plain[i] < 0.9) continue;
            const x = (i % w) / 2;
            const y = ((i / w) | 0) / 2;
            const nr = sampleAt(near, W2, H2, x, y);
            if (nr < 0.01) continue;
            const p = sampleAt(level, W2, H2, x, y);
            if (p >= 0.97 || p < 0.55) continue;
            // fade the lift out towards 55 % (a printed grey band is darker than a shadow left over)
            const k = smooth(0.55, 0.65, p) * smooth(0.9, 1, plain[i]) * nr;
            const g = 1 + (1 / p - 1) * k;
            lum[i] *= g;
            N[i * 3] *= g;
            N[i * 3 + 1] *= g;
            N[i * 3 + 2] *= g;
        }
    }
    // White text a phone writes on its photos ("HONOR 400", "Shot on …", a date) is far brighter than the paper (≈ 1.4
    // here; paper between letters reaches 1.1 at most) and comes in solid strokes — it and its thin dark shadow are made
    // paper white.
    {
        const bright = new Float32Array(n);
        let any = false;
        // (a soft, enlarged photo blurs thin white letters into the paper: a lower limit). And brighter than the paper
        // right around it by ≥ 15 %: where the whole paper reads bright (its light measured a little too dark under
        // uneven light), nothing is the phone's text.
        const wl = 1.22 - 0.07 * blur;
        const rr = Math.max(2, Math.round(Math.max(w, h) / 450));
        const lv = new Float32Array(n);
        const lc = new Float32Array(n);
        for (let i = 0; i < n; i++) if (lum[i] > 0.6 && lum[i] < 1.6) ((lv[i] = lum[i]), (lc[i] = 1));
        const q4l = shrink(lv, w, h, 4);
        const q4c = shrink(lc, w, h, 4);
        const R4 = Math.max(1, Math.round((rr * 6) / 4));
        const lvl = boxBlur(q4l.a, q4l.w, q4l.h, R4);
        const lcc = boxBlur(q4c.a, q4l.w, q4l.h, R4);
        for (let i = 0; i < n; i++) {
            if (lum[i] <= wl) continue;
            const x = (i % w) / 4;
            const y = ((i / w) | 0) / 4;
            const c = sampleAt(lcc, q4l.w, q4l.h, x, y);
            const around = c > 0.05 ? sampleAt(lvl, q4l.w, q4l.h, x, y) / c : 1;
            if (lum[i] < around * 1.15) continue;
            bright[i] = 1;
            any = true;
        }
        if (any) {
            // the bright halos a phone's own sharpening leaves along dark letters are 1–3 px wide (more when the photo
            // is enlarged); the phone's text has strokes ≥ 6 px: thin bright bits are dropped first (an opening)
            const er = 2;
            const opened = maxFilter(minFilter(bright, w, h, er), w, h, er);
            bright.set(opened);
        }
        if (any) {
            const r = Math.max(2, Math.round(Math.max(w, h) / 450));
            const dense = boxBlur(bright, w, h, r);
            const core = new Float32Array(n);
            for (let i = 0; i < n; i++) core[i] = dense[i] > 0.3 ? 1 : 0;
            const near = boxBlur(core, w, h, r * 2);
            // only bright strokes on normal paper: where the paper itself reads bright all around (its light was
            // measured a little too dark, e.g. inside a pale seal), nothing is wiped — the tone curve makes it white anyway
            // (the paper level around, leaving out the bright strokes themselves and the print)
            const sum = new Float32Array(n);
            const cnt = new Float32Array(n);
            for (let i = 0; i < n; i++)
                if (lum[i] > 0.6 && !core[i] && lum[i] < wl) ((sum[i] = lum[i]), (cnt[i] = 1));
            // (worked out on a quarter-size copy — it is smooth anyway)
            const q4 = shrink(sum, w, h, 4);
            const c4 = shrink(cnt, w, h, 4);
            const R6 = Math.max(1, Math.round((r * 6) / 4));
            const sb = boxBlur(boxBlur(q4.a, q4.w, q4.h, R6), q4.w, q4.h, R6);
            const cb = boxBlur(boxBlur(c4.a, q4.w, q4.h, R6), q4.w, q4.h, R6);
            // (the phone writes at the bottom of its photo: only the bottom 15 % of the page is looked at)
            const y0 = Math.floor(h * 0.85) * w;
            for (let i = y0; i < n; i++) {
                // (only on plain paper: the white middle of a logo or a photo's highlights are not the phone's text)
                if (near[i] <= 0.01 || plain[i] < 0.6) continue;
                const x = i % w;
                const y = (i / w) | 0;
                const cc = sampleAt(cb, q4.w, q4.h, x / 4, y / 4);
                if (cc < 0.05 || sampleAt(sb, q4.w, q4.h, x / 4, y / 4) / cc < 1.08) {
                    lum[i] = 1;
                    N[i * 3] = N[i * 3 + 1] = N[i * 3 + 2] = 1;
                }
            }
        }
    }
    // How much each pixel is a picture or coloured print rather than text on paper (0 = text, 1 = picture): pictures (a
    // passport photo, a logo, a coloured band) get a gentle tone — the text curve below would crush a face to black and
    // turn a red logo or blue ribbon into black ink. Strongly coloured ink (a red number, a blue signature) is partly kept
    // too, so it stays coloured instead of going black.
    const protect = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const r = N[i * 3];
        const g = N[i * 3 + 1];
        const b = N[i * 3 + 2];
        const c = Math.max(r, g, b) - Math.min(r, g, b);
        protect[i] = Math.max(1 - plain[i], 0.85 * smooth(0.1, 0.3, c));
    }
    // Thin print that stands out from the paper right around it (washed-out letters, fine lines of a stamp design) is
    // deepened: a pixel darker than its surroundings (≈ 4 px at 200 DPI) by d gets 1.5–3 × d darker. Soft, wide things —
    // show-through from the back, fold lines, shadows — barely differ from their surroundings at that size and stay light.
    if (mode !== "clean") {
        const r = Math.max(2, Math.round((Math.max(w, h) / 700) * (1 + 1.5 * blur)));
        const near = boxBlur(boxBlur(lum, w, h, r), w, h, r);
        const amount = (1.5 + 1.5 * st) * (1 - 0.6 * blur);
        const dMin = Math.max(0.015, 2.5 * grain);
        for (let i = 0; i < n; i++) {
            const d = near[i] - lum[i];
            if (d > dMin && protect[i] < 0.99) {
                const k = 1 - (amount * (1 - protect[i]) * (d - dMin)) / Math.max(0.05, lum[i]);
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
    // (grainy paper: the white point comes down so the grain's darker half still turns white)
    const hi = Math.min(soft ? 0.95 - 0.03 * st : 0.9 - 0.04 * st, 1 - 2.5 * grain);
    const lo = soft ? black : Math.max(black, (0.3 + 0.25 * st) * (1 - 0.5 * blur));
    const k = soft ? 0 : (5 + 5 * st) * (1 - 0.4 * blur);
    const sig = (v) => 1 / (1 + Math.exp(-k * (v - 0.55)));
    const s0 = sig(0);
    const s1 = sig(1);
    const tone = (v) => {
        const t = clamp((v - lo) / (hi - lo), 0, 1);
        return k ? (sig(t) - s0) / (s1 - s0) : Math.pow(t, 1.2);
    };
    const sat = mode === "magic" ? 1.25 + 0.35 * st : soft ? 1.1 : 0;
    // pictures: plain levels from the page's black to just under the paper, a touch of contrast, colour as photographed
    const pb = Math.min(black, 0.08);
    const gentle = (v) => {
        const t = clamp((v - pb) / (0.96 - pb), 0, 1);
        return t - 0.035 * Math.sin(2 * Math.PI * t);
    };
    const picSat = mode === "magic" ? 1.1 : soft ? 1.05 : 0;

    const tmp = new Uint8ClampedArray(px.length);
    for (let i = 0; i < n; i++) {
        const j = i * 4;
        const L = lum[i];
        const pr = mode === "bw" ? 0 : protect[i];
        const T = pr > 0.001 ? tone(L) * (1 - pr) + gentle(L) * pr : tone(L);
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
            const pic = 1 - plain[i];
            const sa = sat * (1 - pic) + picSat * pic;
            for (let c = 0; c < 3; c++) {
                const v = N[i * 3 + c] * k;
                tmp[j + c] = clamp(T + (v - T) * sa, 0, 1) * 255;
            }
        }
        tmp[j + 3] = 255;
    }
    if (mode === "bw") return tmp;
    sharpenInto(tmp, out, w, h, 0.45 + 0.35 * st, 1 + Math.round(2 * blur));
    return out;
}

/**
 * How soft the print's edges are: 0 (sharp, edges ≤ 1.6 px wide) … 1 (≥ 3.6 px — a small or blurry photo enlarged to the
 * page; a sharp photo measures ≈ 1–1.3, a WhatsApp photo of a page enlarged to 200 DPI ≈ 3–4.5). At strong edges (letters, lines: a step ≥ 0.25 over 8 px) the width = the step ÷ the steepest 1-px slope inside
 * it (a crisp edge ≈ 1–2 px, a blurry one wider); median of the strongest 3000 (every other row).
 */
function softness(lum, w, h) {
    const steps = [];
    const widths = [];
    for (let y = 1; y < h - 1; y += 2)
        for (let x = 4; x < w - 4; x++) {
            const i = y * w + x;
            const step = Math.abs(lum[i + 4] - lum[i - 4]);
            if (step < 0.25) continue;
            // one sample per edge: where the step over ±4 is largest
            if (Math.abs(lum[i + 5] - lum[i - 3]) > step || Math.abs(lum[i + 3] - lum[i - 5]) >= step) continue;
            let slope = 0;
            for (let k = -4; k < 4; k++) slope = Math.max(slope, Math.abs(lum[i + k + 1] - lum[i + k]));
            steps.push(step);
            widths.push(step / Math.max(1e-3, slope));
        }
    if (widths.length < 200) return 0;
    const idx = steps.map((_, k) => k).sort((a, b) => steps[b] - steps[a]).slice(0, 3000);
    const ws = idx.map((k) => widths[k]).sort((a, b) => a - b);
    return smooth(1.6, 3.6, ws[ws.length >> 1]);
}

/** A smaller copy of a float image (each f × f block → its mean, or its brightest value with `max`). */
function shrink(a, w, h, f, max = false) {
    const w2 = Math.max(1, Math.ceil(w / f));
    const h2 = Math.max(1, Math.ceil(h / f));
    const out = new Float32Array(w2 * h2);
    for (let y = 0; y < h2; y++)
        for (let x = 0; x < w2; x++) {
            let v = max ? -Infinity : 0,
                k = 0;
            for (let yy = y * f; yy < Math.min(h, y * f + f); yy++)
                for (let xx = x * f; xx < Math.min(w, x * f + f); xx++) {
                    const p = a[yy * w + xx];
                    if (max) v = Math.max(v, p);
                    else v += p;
                    k++;
                }
            out[y * w2 + x] = max ? v : v / Math.max(1, k);
        }
    return { a: out, w: w2, h: h2 };
}

/** Bilinear value of a float image at (x, y) (pixel centres at integer + 0.5 of the full image ÷ factor). */
function sampleAt(a, w, h, x, y) {
    const fx = clamp(x - 0.5, 0, w - 1);
    const fy = clamp(y - 0.5, 0, h - 1);
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = Math.min(w - 1, x0 + 1);
    const y1 = Math.min(h - 1, y0 + 1);
    const ax = fx - x0;
    const ay = fy - y0;
    return (a[y0 * w + x0] * (1 - ax) + a[y0 * w + x1] * ax) * (1 - ay) + (a[y1 * w + x0] * (1 - ax) + a[y1 * w + x1] * ax) * ay;
}

/** Sliding maximum (radius r, both directions) of a float image. */
function maxFilter(a, w, h, r) {
    return slideExt(a, w, h, r, 1);
}
/** Sliding minimum (radius r, both directions) of a float image. */
function minFilter(a, w, h, r) {
    return slideExt(a, w, h, r, -1);
}
/** Separable sliding max (sign 1) / min (sign −1) with a monotonic queue: O(n) whatever the radius. */
function slideExt(a, w, h, r, sign) {
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    const q = new Int32Array(Math.max(w, h));
    const pass = (src, dst, len, count, stride, step) => {
        for (let line = 0; line < count; line++) {
            const base = line * stride;
            let head = 0,
                tail = 0;
            for (let i = 0; i < len + r; i++) {
                if (i < len) {
                    const v = sign * src[base + i * step];
                    while (tail > head && sign * src[base + q[tail - 1] * step] <= v) tail--;
                    q[tail++] = i;
                }
                const c = i - r;
                if (c < 0) continue;
                while (q[head] < c - r) head++;
                dst[base + c * step] = src[base + q[head] * step];
            }
        }
    };
    pass(a, tmp, w, h, w, 1);
    pass(tmp, out, h, w, 1, w);
    return out;
}

/** The grain of plain paper on a 0–1 scale (≈ standard deviation): median difference of light plain-paper pixels from
 * their 3 × 3 average, × 1.5 (≈ 40 000 pixels). */
function paperGrain(lum, plain, w, h) {
    const d = [];
    // (≈ 40 000 samples are plenty; an odd step so they don't line up in columns)
    const step = Math.max(3, Math.floor((w * h) / 40000) | 1);
    for (let i = w + 1; i < w * h - w - 1; i += step) {
        if (plain[i] < 0.9 || lum[i] < 0.85 || lum[i] > 1.15) continue;
        const m =
            (lum[i - w - 1] + lum[i - w] + lum[i - w + 1] + lum[i - 1] + lum[i] + lum[i + 1] + lum[i + w - 1] + lum[i + w] + lum[i + w + 1]) /
            9;
        d.push(Math.abs(lum[i] - m));
    }
    if (d.length < 300) return 0;
    d.sort((a, b) => a - b);
    return Math.min(0.06, d[d.length >> 1] * 1.5);
}

/** Box blur (radius r, both directions) of a float image. */
function boxBlur(a, w, h, r) {
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    // 1 ÷ the number of pixels in the window at each position (fewer at the borders)
    const ix = new Float32Array(w);
    for (let x = 0; x < w; x++) ix[x] = 1 / (Math.min(w - 1, x + r) - Math.max(0, x - r) + 1);
    const iy = new Float32Array(h);
    for (let y = 0; y < h; y++) iy[y] = 1 / (Math.min(h - 1, y + r) - Math.max(0, y - r) + 1);
    for (let y = 0; y < h; y++) {
        const row = y * w;
        let acc = 0;
        for (let x = 0; x < Math.min(r, w); x++) acc += a[row + x];
        for (let x = 0; x < w; x++) {
            if (x + r < w) acc += a[row + x + r];
            if (x - r - 1 >= 0) acc -= a[row + x - r - 1];
            tmp[row + x] = acc * ix[x];
        }
    }
    const col = new Float32Array(w);
    for (let y = 0; y < Math.min(r, h); y++) for (let x = 0; x < w; x++) col[x] += tmp[y * w + x];
    for (let y = 0; y < h; y++) {
        const add = y + r < h ? (y + r) * w : -1;
        const del = y - r - 1 >= 0 ? (y - r - 1) * w : -1;
        const row = y * w;
        const k = iy[y];
        for (let x = 0; x < w; x++) {
            if (add >= 0) col[x] += tmp[add + x];
            if (del >= 0) col[x] -= tmp[del + x];
            out[row + x] = col[x] * k;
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
    const rel = new Float32Array(gn);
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
            rel[gy * gw + gx] = cl[gy * gw + gx] / Math.max(1, upper);
        }
    // Cells of another colour than the paper around them are print too (a pink / blue header band, a pale coloured seal, a
    // coloured frame): a shadow makes paper darker but keeps its colour, a printed band is about as light as the paper but
    // tinted. The paper's colour is taken from a wide area (≈ 1/3 of the page), so light that changes colour slowly across
    // the page (a window, a bluish shade, a warm bulb) is still taken out. Such a cell keeps its own brightness in the
    // divisor (shadows on it still go) but is divided by the colour of the paper around it instead of its own, so its
    // colour stays. Soft (tint 0.03 → 0.06, more room for darker cells, as shadows shift the tint a little): a cell that
    // is only light is never cut out of the estimate, so a wrong guess leaves at most a faint tint, never a streak.
    const keep = new Float32Array(gn);
    {
        const tint = new Float32Array(gn * 3);
        for (let i = 0; i < gn; i++) {
            const l = cl[i] + 1;
            tint[i * 3] = cell[i * 3] / l;
            tint[i * 3 + 1] = cell[i * 3 + 1] / l;
            tint[i * 3 + 2] = cell[i * 3 + 2] / l;
        }
        const area = new Float32Array(gn * 3);
        const RT = 8;
        const tr = [];
        const tg = [];
        const tb = [];
        const ls = [];
        const med = (a) => (a.sort((p, q) => p - q), a[a.length >> 1]);
        for (let gy = 0; gy < gh; gy++)
            for (let gx = 0; gx < gw; gx++) {
                const i = gy * gw + gx;
                if (!ok[i]) continue;
                ls.length = 0;
                for (let y = Math.max(0, gy - RT); y <= Math.min(gh - 1, gy + RT); y++)
                    for (let x = Math.max(0, gx - RT); x <= Math.min(gw - 1, gx + RT); x++) ls.push(cl[y * gw + x]);
                ls.sort((a, b) => a - b);
                const upper = ls[Math.floor(ls.length * 0.75)];
                tr.length = tg.length = tb.length = 0;
                for (let y = Math.max(0, gy - RT); y <= Math.min(gh - 1, gy + RT); y++)
                    for (let x = Math.max(0, gx - RT); x <= Math.min(gw - 1, gx + RT); x++) {
                        const q = y * gw + x;
                        // the paper of the area: its light half
                        if (cl[q] < upper * 0.9) continue;
                        tr.push(tint[q * 3]);
                        tg.push(tint[q * 3 + 1]);
                        tb.push(tint[q * 3 + 2]);
                    }
                if (tr.length < 8) continue;
                area[i * 3] = med(tr);
                area[i * 3 + 1] = med(tg);
                area[i * 3 + 2] = med(tb);
                const d = Math.hypot(tint[i * 3] - area[i * 3], tint[i * 3 + 1] - area[i * 3 + 1], tint[i * 3 + 2] - area[i * 3 + 2]);
                const dark = clamp(1 - cl[i] / upper, 0, 0.5);
                keep[i] = smooth(0.03, 0.06, d / (1 + 4 * dark));
            }
        for (let i = 0; i < gn; i++) {
            const k = keep[i];
            if (!k) continue;
            const l = cl[i] + 1;
            for (let c = 0; c < 3; c++) cell[i * 3 + c] = l * ((1 - k) * tint[i * 3 + c] + k * area[i * 3 + c]);
        }
    }
    // how much of each cell is plain paper (1) or a picture (0) — cleanPage tones pictures gently. A light coloured band
    // is paper of another colour with text on it: mostly text treatment (dark, sharp letters), its colour kept.
    const plain = new Float32Array(gn);
    // (a cell left out for being darker is a picture only when much darker: the edge of a shadow is ≈ 60–74 % of the
    // paper beside it and is still cleaned as paper; a photo or a dark logo is mostly below 50 %)
    for (let i = 0; i < gn; i++) plain[i] = ok[i] ? 1 - 0.3 * keep[i] : smooth(0.45, 0.62, rel[i]);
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
    // the picture areas grown by a cell (a cell half photo, half paper counts as paper above) and softened
    {
        const p2 = new Float32Array(plain);
        for (let gy = 0; gy < gh; gy++)
            for (let gx = 0; gx < gw; gx++) {
                let m = 1;
                for (let y = Math.max(0, gy - 1); y <= Math.min(gh - 1, gy + 1); y++)
                    for (let x = Math.max(0, gx - 1); x <= Math.min(gw - 1, gx + 1); x++) m = Math.min(m, plain[y * gw + x]);
                p2[gy * gw + gx] = m;
            }
        for (let gy = 0; gy < gh; gy++)
            for (let gx = 0; gx < gw; gx++) {
                let a = 0,
                    k = 0;
                for (let y = Math.max(0, gy - 1); y <= Math.min(gh - 1, gy + 1); y++)
                    for (let x = Math.max(0, gx - 1); x <= Math.min(gw - 1, gx + 1); x++) ((a += p2[y * gw + x]), k++);
                plain[gy * gw + gx] = a / k;
            }
    }
    // up to every pixel (bilinear between cell centres)
    const out = new Float32Array(w * h * 3);
    const plainPx = new Float32Array(w * h);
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
            const t = plain[y0 * gw + x0] * (1 - ax) + plain[y0 * gw + x1] * ax;
            const b = plain[y1 * gw + x0] * (1 - ax) + plain[y1 * gw + x1] * ax;
            plainPx[y * w + x] = t * (1 - ay) + b * ay;
        }
    }
    return { bg: out, plain: plainPx };
}

/** Unsharp mask, amount 0–1: radius 1 = a 3 × 3 blur; a wider radius (soft, enlarged print) uses box blurs. */
function sharpenInto(src, out, w, h, amount, radius = 1) {
    if (radius > 1) {
        const n = w * h;
        const ch = new Float32Array(n);
        for (let c = 0; c < 3; c++) {
            for (let i = 0; i < n; i++) ch[i] = src[i * 4 + c];
            const b = boxBlur(ch, w, h, radius);
            for (let i = 0; i < n; i++) out[i * 4 + c] = ch[i] + (ch[i] - b[i]) * amount * 1.6;
        }
        for (let i = 0; i < n; i++) out[i * 4 + 3] = 255;
        return;
    }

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