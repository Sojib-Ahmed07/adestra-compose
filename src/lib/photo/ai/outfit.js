// src/lib/photo/ai/outfit.js
// Outfit change (browser side). The AI (FLUX.2 [klein] on the shop's Cloudflare Worker, via /api/outfit) only supplies the
// NEW CLOTHES. Everything else is the customer's real photo — done the way a Photoshop user lays a suit over a person:
//   1. the prepared portrait (head + shoulders, face points known) is put on plain grey and sent small (< 512 px)
//   2. the AI's picture is lined up with the real face (face mesh points → best scale / turn / shift)
//   3. a clothes mask is cut from the AI picture: below the jaw line, not background, not skin, not beard
//   4. the real person is kept: the whole head (face, hair, ears, beard) and the real neck skin down to the new collar;
//      the old clothes are dropped (the AI's neck / background shows there, its skin colour-matched to the real face)
//   5. the AI clothes go on top of that with soft edges, and get the photo's own grain
// The result (same size as the portrait) then goes through preparePortrait again like a new photo.
import { findFaces } from "./faces";
import { makeCanvas } from "../image";

// Kept to plain shirts / simple dresses (3 Dec, owner): ties, suits and sarees have many small parts the AI gets wrong.
// Dress colours are never skin-like (no maroon / orange / peach), so the join can always tell dress from neck. Necklines are
// close to the neck: less new skin for the AI to draw.
export const OUTFITS = [
    {
        id: "shirt-white",
        group: "Men",
        label: "White formal shirt",
        wear: "a plain white formal cotton shirt with a neat pointed collar, buttoned up to the top button, no tie, no jacket, neatly ironed",
    },
    {
        id: "shirt-blue",
        group: "Men",
        label: "Light blue shirt",
        wear: "a plain light blue formal cotton shirt with a neat pointed collar, buttoned up to the top button, no tie, no jacket, neatly ironed",
    },
    {
        id: "w-salwar",
        group: "Women",
        label: "Salwar kameez + orna",
        wear: "a plain dark bottle-green cotton kameez (long tunic) with a modest round neckline close to the neck and three-quarter sleeves, and a matching plain dark green orna (dupatta) folded neatly and laid over both shoulders, hanging straight down the front on both sides — the orna stays on the shoulders, never on the head",
    },
    {
        id: "w-kameez",
        group: "Women",
        label: "Plain kameez",
        wear: "a plain navy blue cotton kameez (long tunic) with a modest round neckline close to the neck, three-quarter sleeves, no pattern, no embroidery, no orna",
    },
];

// Medium grey (2 Dec: was light grey 214 — a white shirt melted into it, so its edges were lost).
const GREY = [138, 138, 138];

export function outfitPrompt(outfit) {
    return (
        `Change only the clothes of the person in image 0: dress them in ${outfit.wear}. ` +
        "Keep exactly the same person, face, skin tone, head size, head position, neck, shoulders, pose and camera framing as in image 0 — do not move or resize the person. " +
        "Keep the person's own hair (or head covering) exactly as it is, the same length and falling the same way over the shoulders, on top of the new clothes. " +
        "Do not add anything else: no jewellery, necklace, earrings, nose pin, scarf on the head, hood, badge, pin, logo, pocket item or pattern. " +
        "The clothes fit naturally on these shoulders, with real fabric texture, natural folds and seams, and soft even studio light that matches the light on the face. " +
        "Plain solid medium grey studio background (#8a8a8a), evenly lit. Photorealistic head-and-shoulders passport photo, sharp focus, not illustrated, no text."
    );
}

let enabled;
/** Is the outfit change set up on the server? (asked once) */
export function outfitReady() {
    if (!enabled)
        enabled = fetch("/api/outfit", { cache: "no-store" })
            .then((r) => r.json())
            .then((j) => Boolean(j.enabled))
            .catch(() => false);
    return enabled;
}

/**
 * Put an outfit on a prepared portrait.
 * @param {any} portrait   from preparePortrait (needs .data and .face.pts)
 * @param {string} outfitId
 * @param {{ quality?: "normal" | "high", seed?: number, onStep?: (s: string) => void }} [opts]
 * @returns {Promise<{ canvas: HTMLCanvasElement, model: string, warning: string }>}
 */
export async function makeOutfit(portrait, outfitId, { quality = "normal", seed, onStep } = {}) {
    const outfit = OUTFITS.find((o) => o.id === outfitId);
    if (!outfit) throw new Error("Unknown outfit.");
    const { W, H, fg, alpha } = portrait.data;
    const face = portrait.face;
    if (!face?.pts) throw new Error("The face points are missing — try this photo again.");

    // 1. The real person on plain grey (also the picture the AI gets).
    let base = onPlain(fg, alpha, W * H, GREY);
    const baseCanvas = makeCanvas(W, H);
    baseCanvas.getContext("2d").putImageData(new ImageData(base, W, H), 0, 0);

    const k = Math.min(1, 508 / Math.max(W, H));
    const small = makeCanvas(Math.round(W * k), Math.round(H * k));
    const sctx = small.getContext("2d");
    sctx.imageSmoothingQuality = "high";
    sctx.drawImage(baseCanvas, 0, 0, small.width, small.height);
    const outH = 1024;
    const outW = Math.round((outH * W) / H / 16) * 16;

    onStep?.("ai");
    const res = await fetch("/api/outfit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            image: small.toDataURL("image/jpeg", 0.92),
            prompt: outfitPrompt(outfit),
            width: outW,
            height: outH,
            seed: Number.isInteger(seed) ? seed : Math.floor(Math.random() * 2 ** 31),
            quality,
        }),
    });
    if (!res.ok) {
        let msg = "";
        try {
            msg = (await res.json()).error;
        } catch {
            msg = "";
        }
        throw new Error(msg || `The outfit could not be made (error ${res.status}).`);
    }
    const model = res.headers.get("x-model") || "";
    const bitmap = await createImageBitmap(await res.blob());

    // 2. Line the AI picture up with the real face.
    onStep?.("fit");
    const ai0 = makeCanvas(W, H);
    const a0 = ai0.getContext("2d", { willReadFrequently: true });
    a0.imageSmoothingQuality = "high";
    a0.drawImage(bitmap, 0, 0, W, H);
    bitmap.close?.();
    let warning = "";
    const found = await findFaces(ai0);
    // The AI's own background grey: fills the edges left uncovered by the line-up, and goes around the real head.
    const bgc = cornerColour(a0.getImageData(0, 0, W, H).data, W, H) ?? GREY;
    const ai = makeCanvas(W, H);
    const actx = ai.getContext("2d", { willReadFrequently: true });
    actx.fillStyle = `rgb(${bgc.map(Math.round).join(",")})`;
    actx.fillRect(0, 0, W, H);
    if (found[0]?.pts) {
        const t = similarity(found[0].pts, face.pts);
        const scale = Math.hypot(t.a, t.b);
        const turn = (Math.abs(Math.atan2(t.b, t.a)) * 180) / Math.PI;
        if (Math.abs(scale - 1) > 0.18 || turn > 8)
            warning = "The AI changed the head size or angle a lot — check the neck, or press Try again.";
        actx.setTransform(t.a, t.b, -t.b, t.a, t.tx, t.ty);
        actx.drawImage(ai0, 0, 0);
        actx.setTransform(1, 0, 0, 1, 0, 0);
    } else {
        warning = "The face could not be found in the AI picture, so it was not lined up — check the neck, or press Try again.";
        actx.drawImage(ai0, 0, 0);
    }
    const aiPx = actx.getImageData(0, 0, W, H).data;
    base = onPlain(fg, alpha, W * H, bgc);

    // 3–4. Join them.
    onStep?.("join");
    const out = joinOutfit({ W, H, base, alpha, ai: aiPx, face, bg: bgc, group: outfit.group });
    const canvas = makeCanvas(W, H);
    canvas.getContext("2d").putImageData(new ImageData(out, W, H), 0, 0);
    return { canvas, model, warning };
}

/**
 * Best scale + turn + shift (no stretching) that moves points `from` onto `to` (Float32Array x, y, …).
 * Maps (x, y) → (a·x − b·y + tx, b·x + a·y + ty).
 */
export function similarity(from, to) {
    const n = Math.min(from.length, to.length) / 2;
    let fx = 0,
        fy = 0,
        gx = 0,
        gy = 0;
    for (let i = 0; i < n; i++) {
        fx += from[2 * i];
        fy += from[2 * i + 1];
        gx += to[2 * i];
        gy += to[2 * i + 1];
    }
    fx /= n;
    fy /= n;
    gx /= n;
    gy /= n;
    let sxx = 0,
        sab = 0,
        sba = 0;
    for (let i = 0; i < n; i++) {
        const x = from[2 * i] - fx;
        const y = from[2 * i + 1] - fy;
        const u = to[2 * i] - gx;
        const v = to[2 * i + 1] - gy;
        sxx += x * x + y * y;
        sab += x * u + y * v;
        sba += x * v - y * u;
    }
    const a = sxx ? sab / sxx : 1;
    const b = sxx ? sba / sxx : 0;
    return { a, b, tx: gx - (a * fx - b * fy), ty: gy - (b * fx + a * fy) };
}

/** The person (cleaned colours + mask) on a plain colour → RGBA. */
function onPlain(fg, alpha, n, col) {
    const out = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i++) {
        const a = alpha[i] / 255;
        const j = i * 4;
        out[j] = fg[j] * a + col[0] * (1 - a);
        out[j + 1] = fg[j + 1] * a + col[1] * (1 - a);
        out[j + 2] = fg[j + 2] * a + col[2] * (1 - a);
        out[j + 3] = 255;
    }
    return out;
}

/** Average colour of the two top corners (the background), or null when they differ a lot. */
function cornerColour(px, W, H) {
    const box = (x0, y0) => {
        const s = [0, 0, 0];
        let n = 0;
        const bw = Math.round(W * 0.08);
        const bh = Math.round(H * 0.06);
        for (let y = y0; y < y0 + bh; y++)
            for (let x = x0; x < x0 + bw; x++) {
                const j = (y * W + x) * 4;
                s[0] += px[j];
                s[1] += px[j + 1];
                s[2] += px[j + 2];
                n++;
            }
        return s.map((v) => v / n);
    };
    const a = box(Math.round(W * 0.02), Math.round(H * 0.02));
    const b = box(Math.round(W * 0.9), Math.round(H * 0.02));
    const diff = Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
    return diff < 40 ? a.map((v, c) => (v + b[c]) / 2) : null;
}

const smooth = (e0, e1, x) => {
    const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
};

/** Cb / Cr (−0.5…0.5) and luma (0…1) of an RGB pixel. */
function ycc(r, g, b) {
    const y = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return [y, (-0.1687 * r - 0.3313 * g + 0.5 * b) / 255, (0.5 * r - 0.4187 * g - 0.0813 * b) / 255];
}

/** Mean / spread of the skin on the cheeks (between eyes and mouth, inside the face). */
function skinStats(px, W, face) {
    const fh = face.chinY - face.topY;
    const x0 = Math.round(face.cx - face.faceW * 0.32);
    const x1 = Math.round(face.cx + face.faceW * 0.32);
    const y0 = Math.round(face.eyeY + fh * 0.1);
    const y1 = Math.round(face.eyeY + fh * 0.35);
    const sum = [0, 0, 0];
    const sq = [0, 0, 0];
    let n = 0;
    let noise = 0;
    let nn = 0;
    for (let y = Math.max(1, y0); y < y1; y++)
        for (let x = Math.max(1, x0); x < x1; x++) {
            // skip the nose (centre third)
            if (Math.abs(x - face.cx) < face.faceW * 0.1) continue;
            const j = (y * W + x) * 4;
            for (let c = 0; c < 3; c++) {
                sum[c] += px[j + c];
                sq[c] += px[j + c] * px[j + c];
            }
            n++;
            // grain: difference to the average of the 4 neighbours (luma)
            const l = (q) => 0.299 * px[q] + 0.587 * px[q + 1] + 0.114 * px[q + 2];
            const d = l(j) - (l(j - 4) + l(j + 4) + l(j - W * 4) + l(j + W * 4)) / 4;
            noise += d * d;
            nn++;
        }
    if (!n) return null;
    const mean = sum.map((s) => s / n);
    const sd = sq.map((s, c) => Math.sqrt(Math.max(1, s / n - mean[c] * mean[c])));
    return { mean, sd, cc: ycc(...mean), grain: Math.sqrt(noise / Math.max(1, nn)) };
}

/** Pseudo-random normal numbers (fixed seed — the same result each time). */
function gaussian(seed = 7) {
    let s = seed >>> 0;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) + 0.5) / 4294967296;
    return () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());
}

/** 0–1: is this pixel a usual human skin colour (any tone, light to dark)? Brown-orange hue, some colour, not too dark. */
function skinLocus(px, j) {
    const [y, cb, cr] = ycc(px[j], px[j + 1], px[j + 2]);
    if (y < 0.12 || y > 0.97) return 0;
    const c = Math.hypot(cb, cr);
    // skin hue sits between "red" and "yellow": cr clearly positive, cb negative, cr ≥ about half of −cb
    const hue = Math.atan2(cr, -cb); // 0 = yellow-ish, π/2 = red-ish
    return smooth(0.03, 0.055, c) * (1 - smooth(0.24, 0.3, c)) * smooth(0.55, 0.68, hue) * (1 - smooth(1.25, 1.45, hue));
}

// The lower half of the face outline (MediaPipe face-oval points from the right cheek, round the chin, to the left cheek).
const JAW = [454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234];

/** For every column: the y of the jaw line (lowest point of the face outline), or NaN outside the face. */
function jawLine(pts, W) {
    const jaw = new Float32Array(W).fill(NaN);
    for (let k = 0; k + 1 < JAW.length; k++) {
        let x0 = pts[2 * JAW[k]],
            y0 = pts[2 * JAW[k] + 1];
        let x1 = pts[2 * JAW[k + 1]],
            y1 = pts[2 * JAW[k + 1] + 1];
        if (x0 > x1) [x0, y0, x1, y1] = [x1, y1, x0, y0];
        for (let x = Math.max(0, Math.ceil(x0)); x <= Math.min(W - 1, Math.floor(x1)); x++) {
            const y = x1 === x0 ? Math.max(y0, y1) : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
            if (!(jaw[x] >= y)) jaw[x] = y;
        }
    }
    return jaw;
}

/** Box blur of a float mask (separable, radius r), in place. */
function blurMask(m, W, H, r) {
    if (r < 1) return m;
    const tmp = new Float32Array(m.length);
    const n = 2 * r + 1;
    for (let y = 0; y < H; y++) {
        let acc = 0;
        const row = y * W;
        for (let x = -r; x <= r; x++) acc += m[row + Math.min(W - 1, Math.max(0, x))];
        for (let x = 0; x < W; x++) {
            tmp[row + x] = acc / n;
            acc += m[row + Math.min(W - 1, x + r + 1)] - m[row + Math.max(0, x - r)];
        }
    }
    for (let x = 0; x < W; x++) {
        let acc = 0;
        for (let y = -r; y <= r; y++) acc += tmp[Math.min(H - 1, Math.max(0, y)) * W + x];
        for (let y = 0; y < H; y++) {
            m[y * W + x] = acc / n;
            acc += tmp[Math.min(H - 1, y + r + 1) * W + x] - tmp[Math.max(0, y - r) * W + x];
        }
    }
    return m;
}

/**
 * Real person + the AI's new clothes on top.
 *   base  = the real person on the AI's background grey (RGBA), alpha = the real person's mask (0–255)
 *   ai    = the AI picture, already lined up (RGBA), bg = its background colour
 * Pure arrays — also runs in Node (tests). Returns RGBA.
 */
export function joinOutfit({ W, H, base, alpha, ai, face, bg, group }) {
    const n = W * H;
    const fh = Math.max(1, face.chinY - face.topY);
    const jaw = jawLine(face.pts, W);
    // Beside the face (no jaw line there) clothes may start halfway between the cheek points and the chin.
    const sideY = (face.pts[2 * 454 + 1] + face.pts[2 * 234 + 1]) / 2;
    const besideY = sideY + (face.chinY - sideY) * 0.5;
    const real = skinStats(base, W, face);
    const fake = skinStats(ai, W, face);
    const bgc = bg ?? GREY;
    const luma = (px, j) => (0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2]) / 255;
    const skinLike = (px, j, cc, sd = 0.04) => {
        if (!cc) return 0;
        const [y, cb, cr] = ycc(px[j], px[j + 1], px[j + 2]);
        if (y < 0.1 || y > 0.97) return 0;
        const d2 = (cb - cc[1]) ** 2 + (cr - cc[2]) ** 2;
        // white / grey (a white shirt, a grey wall) is never skin: skin always has some colour
        return Math.exp(-d2 / (2 * sd * sd)) * smooth(0.018, 0.04, Math.hypot(cb, cr));
    };
    // Beard zone: a thin band hugging the jaw line, about the width of the neck (a black collar lower down is not a beard).
    // (none for the women's dresses: there a dark band under the chin is old clothes, e.g. a black top, not a beard)
    const beard = (x, y) => {
        if (group === "Women") return 0;
        const line = Number.isNaN(jaw[x]) ? face.chinY : jaw[x];
        return (
            (1 - smooth(face.faceW * 0.26, face.faceW * 0.36, Math.abs(x - face.cx))) *
            (1 - smooth(line + fh * 0.08, line + fh * 0.15, y))
        );
    };

    // 3. Clothes mask from the AI picture.
    const cloth = new Float32Array(n);
    for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
            const from = Number.isNaN(jaw[x]) ? besideY : jaw[x] + fh * 0.02;
            const allowed = smooth(from, from + fh * 0.05, y);
            if (allowed <= 0) continue;
            const j = (y * W + x) * 4;
            const dBg = Math.abs(ai[j] - bgc[0]) + Math.abs(ai[j + 1] - bgc[1]) + Math.abs(ai[j + 2] - bgc[2]);
            const person = smooth(16, 42, dBg);
            // skin: like the AI's cheeks, or (around the neck / chest) any usual skin colour — the AI often draws the neck
            // in another tone than its face, and that must not be taken for clothes (the dresses are never skin-coloured)
            const nearNeck = Math.abs(x - face.cx) < face.faceW * 0.75 && y < face.chinY + fh * 1.4;
            const skin = Math.max(skinLike(ai, j, fake?.cc ?? real?.cc, 0.055), nearNeck ? skinLocus(ai, j) : 0);
            const dark = 1 - smooth(0.22, 0.4, luma(ai, j));
            cloth[y * W + x] = allowed * person * (1 - skin) * (1 - dark * beard(x, y));
        }
    // clean it: no specks, no holes, soft 1–2 px edge
    blurMask(cloth, W, H, Math.max(1, Math.round(fh * 0.012)));
    for (let i = 0; i < n; i++) cloth[i] = smooth(0.35, 0.65, cloth[i]);
    blurMask(cloth, W, H, 1);

    // 4. What of the real person to keep: the whole head above the jaw line; below it only skin (the neck) and the beard.
    const keep = new Float32Array(n);
    for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
            const i = y * W + x;
            const j = i * 4;
            const a = alpha[i] / 255;
            const line = Number.isNaN(jaw[x]) ? besideY : jaw[x];
            // on the person the switch is quick (along the jaw); on the background it fades slowly (no line in the grey)
            const head = 1 - smooth(line - fh * (0.02 + 0.3 * (1 - a)), line + fh * 0.03, y);
            if (head >= 1) {
                keep[i] = 1; // the real photo as it is (the person, and plain background around them)
                continue;
            }
            const skin = skinLike(base, j, real?.cc);
            const dark = (1 - smooth(0.25, 0.42, luma(base, j))) * beard(x, y);
            keep[i] = head + (1 - head) * a * Math.max(skin, dark);
        }
    blurMask(keep, W, H, Math.max(1, Math.round(fh * 0.008)));

    // 4b. Hair (or a head scarf) hanging below the jaw is the customer's own: where the AI also kept hair there, the real
    // hair goes on top of the new clothes (before, it was cut off at the jaw and the AI's version showed below).
    const hair = hairBelowJaw({
        W,
        H,
        base,
        ai,
        alpha,
        face,
        jaw,
        besideY,
        fh,
        women: group === "Women",
        skinReal: (j) => skinLike(base, j, real?.cc),
        skinAi: (j) => skinLike(ai, j, fake?.cc ?? real?.cc),
    });

    // 5a. The AI's own neck / chest is often drawn in another tone than its face (warmer, brighter). Its skin below the jaw
    // is first brought to the colour of the real cheeks (colour fully; brightness only into 78–97 % of the cheeks, a neck is
    // a little darker than the face).
    ai = evenNeck({ W, H, ai, cloth, jaw, besideY, fh, bgc, real, cc: fake?.cc ?? real?.cc, skinLike });

    // 5. Skin colour (3 Dec: the throat still showed a colour step). The AI draws its own neck / chest in its own light, so
    // one colour shift taken from the cheeks is not enough. A smooth correction (AI → real, per colour, on a log scale) is
    // measured wherever BOTH pictures show skin (lower face, real neck) and spread out from there, so the AI's skin meets the
    // real skin with no step and keeps the same tone further down (a lower neckline).
    const field = skinField({
        W,
        H,
        base,
        ai,
        alpha,
        cloth,
        keep,
        face,
        fh,
        skinReal: (j) => skinLike(base, j, real?.cc, 0.05),
        skinAi: (j) => skinLike(ai, j, fake?.cc ?? real?.cc, 0.05),
        real,
        fake,
    });
    const grain = real && fake ? Math.sqrt(Math.max(0, real.grain ** 2 - fake.grain ** 2)) * 0.8 : 0;
    const noise = gaussian(W * 31 + H);

    // 6. Join: the AI picture (its skin corrected), the real kept parts over it, the AI clothes over those, real hair on top.
    const out = new Uint8ClampedArray(n * 4);
    const top = face.eyeY;
    for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
            const i = y * W + x;
            const j = i * 4;
            const c = cloth[i];
            const k = Math.max(keep[i] * (1 - c), hair ? hair[i] : 0);
            let r = ai[j],
                g = ai[j + 1],
                b = ai[j + 2];
            // the AI's own skin (not clothes, not background) gets the correction
            if (k < 0.999 && y > top) {
                const dBg = Math.abs(r - bgc[0]) + Math.abs(g - bgc[1]) + Math.abs(b - bgc[2]);
                const s = (1 - c) * smooth(16, 42, dBg) * smooth(top, top + fh * 0.3, y);
                if (s > 0.01) {
                    const d = field(x, y);
                    r += ((r + 10) * d[0] - 10 - r) * s;
                    g += ((g + 10) * d[1] - 10 - g) * s;
                    b += ((b + 10) * d[2] - 10 - b) * s;
                }
            }
            if (grain > 0.5 && k < 0.99) {
                const z = noise() * grain;
                r += z;
                g += z;
                b += z;
            }
            out[j] = base[j] * k + r * (1 - k);
            out[j + 1] = base[j + 1] * k + g * (1 - k);
            out[j + 2] = base[j + 2] * k + b * (1 - k);
            out[j + 3] = 255;
        }
    return out;
}
/**
 * Smooth skin-colour correction AI → real. Measured on a coarse grid (cells ≈ 1/60 face height) where both pictures
 * show skin, at two sizes (near: 0.1 face heights, far: 0.35), then filled outwards; far from any measurement the
 * cheek-to-cheek ratio is used. Returns (x, y) → [kr, kg, kb], multipliers for (value + 10).
 */
function skinField({ W, H, base, ai, alpha, cloth, keep, face, fh, skinReal, skinAi, real, fake }) {
    const s = Math.max(1, Math.round(fh / 60));
    const gw = Math.ceil(W / s);
    const gh = Math.ceil(H / s);
    const gn = gw * gh;
    const wt = new Float32Array(gn);
    const sum = [new Float32Array(gn), new Float32Array(gn), new Float32Array(gn)];
    const y0 = Math.max(0, Math.round(face.eyeY + fh * 0.15));
    let tw = 0;
    const tot = [0, 0, 0];
    for (let y = y0; y < H; y++)
        for (let x = 0; x < W; x++) {
            const i = y * W + x;
            // only real skin that is really shown (face, the kept neck) — never old clothes of a skin-like colour
            if (alpha[i] < 200 || cloth[i] > 0.3 || keep[i] < 0.5) continue;
            if (y > face.chinY + fh * 0.7 || Math.abs(x - face.cx) > face.faceW * 0.6) continue;
            const j = i * 4;
            let w = skinReal(j) * skinAi(j);
            if (w < 0.05) continue;
            // the same skin in both pictures differs by a shade, not by half: a big difference is something else
            // (hair, a shadow, a misplaced edge) and is not trusted
            const lr = Math.log(
                (base[j] * 0.3 + base[j + 1] * 0.59 + base[j + 2] * 0.11 + 10) / (ai[j] * 0.3 + ai[j + 1] * 0.59 + ai[j + 2] * 0.11 + 10),
            );
            w *= Math.exp(-(lr * lr) / (2 * 0.2 * 0.2));
            const g = ((y / s) | 0) * gw + ((x / s) | 0);
            wt[g] += w;
            tw += w;
            for (let c = 0; c < 3; c++) {
                const d = Math.log((base[j + c] + 10) / (ai[j + c] + 10));
                sum[c][g] += w * d;
                tot[c] += w * d;
            }
        }
    // far away: the overall measured shift, or the cheeks
    const d0 = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
        if (tw > 50) d0[c] = tot[c] / tw;
        else if (real && fake) d0[c] = Math.log((real.mean[c] + 10) / (fake.mean[c] + 10));
        d0[c] = Math.max(-0.4, Math.min(0.4, d0[c]));
    }
    const per = s * s; // weight per cell → share of the cell
    const level = (r) => {
        const w = blurMask(
            Float32Array.from(wt, (v) => v / per),
            gw,
            gh,
            r,
        );
        blurMask(w, gw, gh, r);
        const m = sum.map((a) => {
            const b = blurMask(
                Float32Array.from(a, (v) => v / per),
                gw,
                gh,
                r,
            );
            return blurMask(b, gw, gh, r);
        });
        return { w, m };
    };
    const near = level(Math.max(1, Math.round((fh * 0.1) / s)));
    const far = level(Math.max(2, Math.round((fh * 0.35) / s)));
    const grid = [new Float32Array(gn), new Float32Array(gn), new Float32Array(gn)];
    for (let g = 0; g < gn; g++) {
        const c1 = smooth(0, 0.12, near.w[g]);
        const c2 = smooth(0, 0.05, far.w[g]);
        for (let c = 0; c < 3; c++) {
            const d1 = near.w[g] > 1e-4 ? near.m[c][g] / near.w[g] : 0;
            const d2 = far.w[g] > 1e-4 ? far.m[c][g] / far.w[g] : 0;
            const d = c1 * d1 + (1 - c1) * (c2 * d2 + (1 - c2) * d0[c]);
            grid[c][g] = Math.exp(Math.max(-0.5, Math.min(0.5, d)));
        }
    }
    const out = [1, 1, 1];
    return (x, y) => {
        const fx = Math.min(gw - 1, Math.max(0, x / s - 0.5));
        const fy = Math.min(gh - 1, Math.max(0, y / s - 0.5));
        const x0 = fx | 0;
        const y0g = fy | 0;
        const x1 = Math.min(gw - 1, x0 + 1);
        const y1 = Math.min(gh - 1, y0g + 1);
        const ax = fx - x0;
        const ay = fy - y0g;
        for (let c = 0; c < 3; c++) {
            const G = grid[c];
            const top = G[y0g * gw + x0] * (1 - ax) + G[y0g * gw + x1] * ax;
            const bot = G[y1 * gw + x0] * (1 - ax) + G[y1 * gw + x1] * ax;
            out[c] = top * (1 - ay) + bot * ay;
        }
        return out;
    };
}

/**
 * Hair / head scarf below the jaw that is in BOTH pictures (the AI kept it there too), followed down from the head
 * column by column. Colours come from the top of the head in each picture. Returns a soft mask (0–1) or null.
 * Men: only beside the face (never under the chin — that is the beard / collar), at most 0.35 face heights down.
 */
function hairBelowJaw({ W, H, base, ai, alpha, face, jaw, besideY, fh, women, skinReal, skinAi }) {
    const model = (px, useAlpha) => {
        const ys0 = Math.max(0, Math.round(face.topY - fh * 0.3));
        const ys1 = Math.max(0, Math.round(face.topY - fh * 0.06));
        const v = [];
        for (let y = ys0; y < ys1; y++)
            for (let x = Math.round(face.cx - face.faceW * 0.3); x < face.cx + face.faceW * 0.3; x++) {
                if (x < 0 || x >= W) continue;
                const i = y * W + x;
                if (useAlpha && alpha[i] < 230) continue;
                v.push(ycc(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]));
            }
        if (v.length < 30) return null;
        const m = [0, 0, 0];
        for (const p of v) for (let c = 0; c < 3; c++) m[c] += p[c] / v.length;
        let sy = 0,
            sc = 0;
        for (const p of v) {
            sy += (p[0] - m[0]) ** 2;
            sc += (p[1] - m[1]) ** 2 + (p[2] - m[2]) ** 2;
        }
        return { m, sy: Math.max(0.07, 1.6 * Math.sqrt(sy / v.length)), sc: Math.max(0.03, 1.6 * Math.sqrt(sc / v.length)) };
    };
    const mr = model(base, true);
    const ma = model(ai, false);
    if (!mr || !ma) return null;
    const n = W * H;
    const like = (px, j, md) => {
        const [y, cb, cr] = ycc(px[j], px[j + 1], px[j + 2]);
        return Math.exp(
            -((y - md.m[0]) ** 2) / (2 * md.sy * md.sy) - ((cb - md.m[1]) ** 2 + (cr - md.m[2]) ** 2) / (2 * md.sc * md.sc),
        );
    };
    const y0 = Math.max(0, Math.round(Math.min(besideY, face.chinY) - fh * 0.25));
    const Lr = new Float32Array(n);
    const La = new Float32Array(n);
    for (let y = y0; y < H; y++)
        for (let x = 0; x < W; x++) {
            const i = y * W + x;
            const j = i * 4;
            if (alpha[i] < 40) continue;
            // (light brown hair can look a little like skin, so skin only lowers it)
            Lr[i] = (alpha[i] / 255) * like(base, j, mr) * (1 - 0.6 * skinReal(j));
            La[i] = like(ai, j, ma) * (1 - 0.6 * skinAi(j));
        }
    blurMask(Lr, W, H, Math.max(1, Math.round(fh * 0.012)));
    blurMask(La, W, H, Math.max(1, Math.round(fh * 0.03))); // the AI's hair may sit a few pixels off
    const L = new Float32Array(n);
    for (let i = 0; i < n; i++) L[i] = Math.min(Lr[i], La[i] * 1.4);
    const mask = new Float32Array(n);
    const gap = Math.max(2, Math.round(fh * 0.05));
    const reach = Math.round(fh * 0.15);
    let any = false;
    for (let x = 0; x < W; x++) {
        const side = Math.abs(x - face.cx) > face.faceW * 0.32;
        if (!side && !women) continue;
        const line = Number.isNaN(jaw[x]) ? besideY : jaw[x];
        // it has to come down from the head: hair already just above the jaw line in this column
        const ya = Math.max(y0, Math.round(line - reach));
        let seen = 0;
        for (let y = ya; y < line; y++) if (Lr[y * W + x] > 0.25) seen++;
        if (seen < (line - ya) * 0.5) continue;
        const last = women ? (side ? H : Math.min(H, face.chinY + fh * 1.2)) : Math.min(H, line + fh * 0.35);
        let miss = 0;
        for (let y = Math.round(line); y < last; y++) {
            if (L[y * W + x] > 0.22) {
                mask[y * W + x] = 1;
                miss = 0;
                any = true;
            } else if (++miss > gap) break;
        }
    }
    if (!any) return null;
    // soft edges; single stray columns fade out
    blurMask(mask, W, H, Math.max(1, Math.round(fh * 0.01)));
    for (let i = 0; i < n; i++) mask[i] = smooth(0.3, 0.7, mask[i]) * (alpha[i] / 255);
    return mask;
}

/** The AI's skin below the jaw → the real cheeks' colour (see step 5a). Returns a new RGBA array (or the same one). */
function evenNeck({ W, H, ai, cloth, jaw, besideY, fh, bgc, real, cc, skinLike }) {
    if (!real || !cc) return ai;
    const lineOf = (x) => (Number.isNaN(jaw[x]) ? besideY : jaw[x]);
    const notBg = (j) => smooth(16, 42, Math.abs(ai[j] - bgc[0]) + Math.abs(ai[j + 1] - bgc[1]) + Math.abs(ai[j + 2] - bgc[2]));
    let n = 0;
    const m = [0, 0, 0];
    for (let x = 0; x < W; x++) {
        const line = lineOf(x);
        for (let y = Math.max(0, Math.round(line + fh * 0.05)); y < Math.min(H, line + fh * 1.3); y++) {
            const i = y * W + x;
            const j = i * 4;
            if (cloth[i] > 0.3 || notBg(j) < 0.9 || skinLike(ai, j, cc, 0.07) < 0.3) continue;
            const v = ycc(ai[j], ai[j + 1], ai[j + 2]);
            m[0] += v[0];
            m[1] += v[1];
            m[2] += v[2];
            n++;
        }
    }
    if (n < (fh * 0.06) ** 2) return ai;
    for (let c = 0; c < 3; c++) m[c] /= n;
    const t = real.cc;
    const ky = Math.min(real.cc[0] * 0.97, Math.max(real.cc[0] * 0.78, m[0])) / m[0];
    const dcb = (t[1] - m[1]) * 255;
    const dcr = (t[2] - m[2]) * 255;
    if (Math.abs(ky - 1) < 0.01 && Math.abs(dcb) < 0.5 && Math.abs(dcr) < 0.5) return ai;
    const out = Uint8ClampedArray.from(ai);
    for (let x = 0; x < W; x++) {
        const line = lineOf(x);
        for (let y = Math.max(0, Math.round(line - fh * 0.03)); y < H; y++) {
            const i = y * W + x;
            const j = i * 4;
            const w = smooth(line - fh * 0.02, line + fh * 0.12, y) * (1 - cloth[i]) * notBg(j);
            if (w < 0.01) continue;
            const r = ai[j],
                g = ai[j + 1],
                b = ai[j + 2];
            const Y = 0.299 * r + 0.587 * g + 0.114 * b;
            const cb = -0.1687 * r - 0.3313 * g + 0.5 * b + dcb;
            const cr = 0.5 * r - 0.4187 * g - 0.0813 * b + dcr;
            const Y2 = Y * ky;
            out[j] = r + (Y2 + 1.402 * cr - r) * w;
            out[j + 1] = g + (Y2 - 0.344136 * cb - 0.714136 * cr - g) * w;
            out[j + 2] = b + (Y2 + 1.772 * cb - b) * w;
        }
    }
    return out;
}