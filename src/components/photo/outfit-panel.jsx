// src/components/photo/outfit-panel.jsx
"use client";

import { useState } from "react";
import { Loader2, RefreshCw, Shirt, Undo2 } from "lucide-react";
import { OUTFITS, makeOutfit } from "@/lib/photo/ai/outfit";
import { canvasToBlob } from "@/lib/photo/export";
import { useStoredState } from "@/lib/use-stored";
import { cn } from "@/lib/utils";
import { stepText } from "./use-portraits";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/interactive";

const qualities = [
    { value: "normal", label: "Normal (≈ 80 a day)" },
    { value: "high", label: "High (≈ 6 a day)" },
];
const busyText = {
    ai: "The AI is drawing the clothes… (10–40 seconds)",
    fit: "Lining it up with the real face…",
    join: "Putting the real face and hair back…",
};
const groups = [...new Set(OUTFITS.map((o) => o.group))];
const MAX_TRIES = 6;

/**
 * Outfit tab of the photo editor (auto passport). Each try is a new photo: the AI's clothes + the customer's real head.
 * Choosing a try sends it through the normal steps again (background, crop, light). The person keeps:
 *   ownImage / ownPortrait — the photo before any outfit (Back to own clothes, and every new try starts from it)
 *   outfitTries [{ key, outfit, label, url, img, warning }], outfitUsed (key of the try in use)
 */
export function OutfitPanel({ p, onChange }) {
    const [choice, setChoice] = useStoredState("outfit:choice", OUTFITS[0].id, (v) => OUTFITS.some((o) => o.id === v));
    const [quality, setQuality] = useStoredState("outfit:quality", "normal", (v) => v === "normal" || v === "high");
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");
    const tries = p.outfitTries ?? [];
    const used = tries.find((t) => t.key === p.outfitUsed);
    const working = p.status in stepText;
    const outfit = OUTFITS.find((o) => o.id === choice);

    const use = (t, list = tries) =>
        onChange({
            image: { img: t.img, url: t.url },
            status: "queued",
            error: "",
            strokes: [],
            strokesRev: (p.strokesRev || 0) + 1,
            ownImage: p.ownImage ?? p.image,
            ownPortrait: p.ownPortrait ?? p.portrait,
            outfitTries: list,
            outfitUsed: t.key,
        });

    const make = async (outfitId) => {
        setBusy("ai");
        setError("");
        try {
            const r = await makeOutfit(p.ownPortrait ?? p.portrait, outfitId, { quality, onStep: setBusy });
            const blob = await canvasToBlob(r.canvas, "image/jpeg", 0.95);
            const t = {
                key: Date.now(),
                outfit: outfitId,
                label: OUTFITS.find((o) => o.id === outfitId)?.label ?? "",
                url: URL.createObjectURL(blob),
                img: r.canvas,
                warning: r.warning,
            };
            const list = [...tries, t].slice(-MAX_TRIES);
            use(t, list);
        } catch (err) {
            console.error(err);
            setError(err?.message || "The outfit could not be made.");
        } finally {
            setBusy("");
        }
    };

    const backToOwn = () =>
        onChange({
            image: p.ownImage,
            portrait: p.ownPortrait,
            status: "done",
            error: "",
            strokes: [],
            strokesRev: (p.strokesRev || 0) + 1,
            ownImage: null,
            ownPortrait: null,
            outfitUsed: null,
        });

    return (
        <div className="space-y-4">
            <p className="text-xs text-muted">
                The AI draws only the clothes. The face, hair and ears stay the customer&apos;s own photo, lined up and joined under the
                chin. Make 2–3 tries and pick the most natural one.
            </p>

            {groups.map((g) => (
                <div key={g} className="space-y-1.5">
                    <p className="text-xs font-medium text-muted">{g}</p>
                    <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={`${g} outfits`}>
                        {OUTFITS.filter((o) => o.group === g).map((o) => (
                            <button
                                key={o.id}
                                type="button"
                                role="radio"
                                aria-checked={choice === o.id}
                                onClick={() => setChoice(o.id)}
                                className={cn(
                                    "rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
                                    choice === o.id
                                        ? "border-brand-500 bg-brand-50 text-brand-700"
                                        : "border-line bg-surface text-ink-700 hover:border-line-strong",
                                )}
                            >
                                {o.label}
                            </button>
                        ))}
                    </div>
                </div>
            ))}

            <div className="space-y-1.5">
                <p className="text-xs font-medium text-muted">Quality (free each day)</p>
                <Segmented size="sm" options={qualities} value={quality} onChange={setQuality} />
            </div>

            <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="accent" disabled={Boolean(busy)} onClick={() => make(choice)}>
                    <Shirt className="h-4 w-4" /> Put on: {outfit?.label}
                </Button>
                {used ? (
                    <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => make(used.outfit)}>
                        <RefreshCw className="h-4 w-4" /> Try again
                    </Button>
                ) : null}
                {p.ownImage ? (
                    <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={backToOwn}>
                        <Undo2 className="h-4 w-4" /> Back to own clothes
                    </Button>
                ) : null}
            </div>

            {busy ? (
                <p className="flex items-center gap-2 text-sm text-muted" role="status">
                    <Loader2 className="h-4 w-4 animate-spin" /> {busyText[busy] ?? "Working…"}
                </p>
            ) : working && p.ownImage ? (
                <p className="flex items-center gap-2 text-sm text-muted" role="status">
                    <Loader2 className="h-4 w-4 animate-spin" /> {stepText[p.status]}
                </p>
            ) : null}
            {error ? <p className="text-sm text-danger">{error}</p> : null}
            {used?.warning && !busy ? <p className="text-sm text-warn">{used.warning}</p> : null}

            {tries.length ? (
                <div className="space-y-1.5">
                    <p className="text-xs font-medium text-muted">Tries — click one to use it</p>
                    <div className="flex flex-wrap gap-2">
                        {tries.map((t) => (
                            <button
                                key={t.key}
                                type="button"
                                onClick={() => t.key !== p.outfitUsed && use(t)}
                                disabled={Boolean(busy)}
                                className={cn(
                                    "w-20 overflow-hidden rounded-lg border-2 bg-paper text-left",
                                    t.key === p.outfitUsed ? "border-brand-500" : "border-transparent hover:border-line-strong",
                                )}
                                title={t.label}
                            >
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img src={t.url} alt={t.label} className="block aspect-[5/6] w-full object-cover object-top" />
                                <span className="block truncate px-1 py-0.5 text-[10px] text-muted">{t.label}</span>
                            </button>
                        ))}
                    </div>
                </div>
            ) : null}
        </div>
    );
}