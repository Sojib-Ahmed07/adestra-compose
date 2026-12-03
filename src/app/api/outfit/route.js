// src/app/api/outfit/route.js
// Outfit change: forwards a small head-and-shoulders picture + the outfit prompt from a signed-in staff member to the
// shop's Cloudflare Worker (POST /outfit, FLUX.2 [klein] on Workers AI's free plan) and returns the edited picture.
// The real face is put back in the browser afterwards (lib/photo/ai/outfit.js). The Worker key never reaches the browser.
// Same env as the cut-out: CUTOUT_URL (the Worker's address) and CUTOUT_KEY (its SHOP_KEY).
import { getCurrentUser } from "@/server/session";
import { logError } from "@/server/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BYTES = 1024 * 1024; // the picture sent is < 512 × 512, far below this

const config = () => ({ url: process.env.CUTOUT_URL?.trim().replace(/\/+$/, ""), key: process.env.CUTOUT_KEY?.trim() });
const fail = (error, status) => Response.json({ error }, { status });

/** Is the outfit change set up? (the tools only show it when it is) */
export async function GET() {
    const user = await getCurrentUser();
    if (!user) return Response.json({ enabled: false }, { status: 401 });
    const { url, key } = config();
    return Response.json({ enabled: Boolean(url && key) });
}

export async function POST(request) {
    const user = await getCurrentUser();
    if (!user) return fail("Please sign in again.", 401);
    const { url, key } = config();
    if (!url || !key) return fail("The outfit change isn't set up (CUTOUT_URL / CUTOUT_KEY).", 503);

    const body = await request.text();
    if (!body) return fail("Nothing was sent.", 400);
    if (body.length > MAX_BYTES) return fail("The picture is too big.", 413);
    try {
        JSON.parse(body);
    } catch {
        return fail("Bad request.", 400);
    }

    try {
        const res = await fetch(`${url}/outfit`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-shop-key": key },
            body,
            signal: AbortSignal.timeout(58000),
        });
        if (!res.ok) {
            let error = "";
            try {
                error = (await res.json()).error || "";
            } catch {
                error = "";
            }
            if (res.status === 401) return fail("The Cloudflare key doesn't match (check CUTOUT_KEY and the Worker's SHOP_KEY).", 502);
            if (res.status === 404 || res.status === 405 || (!error && res.status >= 500))
                return fail("The Cloudflare Worker has no outfit part yet — paste the new Worker code.", 502);
            return fail(error || `Cloudflare error ${res.status}`, res.status);
        }
        const out = await res.arrayBuffer();
        return new Response(out, {
            headers: {
                "content-type": res.headers.get("content-type") || "image/jpeg",
                "x-model": res.headers.get("x-model") || "",
                "cache-control": "no-store",
            },
        });
    } catch (err) {
        logError("outfit", err);
        return fail(err?.name === "TimeoutError" ? "Cloudflare took too long — try again." : "Couldn't reach Cloudflare.", 504);
    }
}