// src/components/tools/admission-photo.jsx
"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { warmMatte } from "@/lib/photo/ai/matte";
import { cutoutWhole } from "@/lib/photo/ai/portrait";
import { makeCanvas, renderEdit, srcH, srcW } from "@/lib/photo/image";
import { cleanSignature } from "@/lib/photo/signature";
import { downloadBlob, encodeUnder } from "@/lib/photo/export";
import { useStoredState } from "@/lib/use-stored";
import { BgPicker, KEEP } from "@/components/photo/bg-picker";
import { CutoutChoice } from "@/components/photo/cutout-choice";
import { PhotoSlot } from "@/components/photo/photo-slot";
import { Button } from "@/components/ui/button";
import { Card, Step } from "@/components/ui/misc";
import { Checkbox, Field, NumberInput } from "@/components/ui/form";

// Sizes asked for by admission forms (Teletalk etc.).
const KINDS = {
    photo: { title: "Photo", w: 300, h: 300, kb: 100, file: "photo", guide: "face", fit: "cover" },
    sign: { title: "Signature", w: 300, h: 80, kb: 60, file: "signature", guide: "none", fit: "contain" },
};

/**
 * Signature photo → white paper, solid ink, cut to the ink with a little room around it.
 * Done on the whole photo (before framing) so the paper level is measured on the paper itself.
 */
function cleanAndTrim(img) {
    const k = Math.min(1, 2000 / Math.max(srcW(img), srcH(img)));
    const c = makeCanvas(srcW(img) * k, srcH(img) * k);
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    cleanSignature(c, { strength: 0.7, ink: "original" });

    // Ink box: rows / columns with a few clearly dark pixels (single specks ignored).
    const { width: W, height: H } = c;
    const d = ctx.getImageData(0, 0, W, H).data;
    const rows = new Uint32Array(H);
    const cols = new Uint32Array(W);
    for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
            const i = (y * W + x) * 4;
            if (d[i] + d[i + 1] + d[i + 2] < 540) {
                rows[y]++;
                cols[x]++;
            }
        }
    const min = Math.max(2, Math.round(Math.min(W, H) * 0.003));
    const first = (a) => a.findIndex((v) => v >= min);
    const last = (a) => a.length - 1 - [...a].reverse().findIndex((v) => v >= min);
    const x0 = first(cols);
    const y0 = first(rows);
    if (x0 < 0 || y0 < 0) return c; // no ink found — keep the whole photo
    const x1 = last(cols);
    const y1 = last(rows);
    const pad = Math.round(Math.max(x1 - x0, y1 - y0) * 0.05) + 4;
    const bx = Math.max(0, x0 - pad);
    const by = Math.max(0, y0 - pad);
    const bw = Math.min(W, x1 + pad + 1) - bx;
    const bh = Math.min(H, y1 + pad + 1) - by;
    const out = makeCanvas(bw, bh);
    out.getContext("2d").drawImage(c, bx, by, bw, bh, 0, 0, bw, bh);
    return out;
}

const validSettings = (s) =>
    s &&
    typeof s === "object" &&
    Number.isFinite(s.photoKb) &&
    Number.isFinite(s.signKb) &&
    typeof s.clean === "boolean" &&
    typeof s.bg === "string";

export function AdmissionPhotoTool() {
    const [settings, setSettings] = useStoredState(
        "admission-photo:settings",
        { photoKb: KINDS.photo.kb, signKb: KINDS.sign.kb, clean: true, bg: KEEP },
        validSettings,
    );
    const [photo, setPhoto] = useState(null);
    const [sign, setSign] = useState(null);
    const set = (patch) => setSettings((s) => ({ ...s, ...patch }));

    return (
        <div className="grid gap-6 lg:grid-cols-2">
            <Part
                n={1}
                kind={KINDS.photo}
                value={photo}
                onChange={setPhoto}
                kb={settings.photoKb}
                onKb={(photoKb) => set({ photoKb })}
                bg={settings.bg}
                extra={
                    <div className="space-y-3">
                        <Field label="Background">
                            <BgPicker value={settings.bg} onChange={(bg) => set({ bg })} id="adm-bg" />
                        </Field>
                        {settings.bg !== KEEP ? <CutoutChoice /> : null}
                    </div>
                }
            />
            <Part
                n={2}
                kind={KINDS.sign}
                value={sign}
                onChange={setSign}
                kb={settings.signKb}
                onKb={(signKb) => set({ signKb })}
                clean={settings.clean}
                help="With the background removed, the signature is cut to fit by itself. Zoom or move only if needed."
                extra={
                    <Checkbox
                        label="Remove background (white paper, dark ink)"
                        checked={settings.clean}
                        onChange={(e) => set({ clean: e.target.checked })}
                    />
                }
            />
        </div>
    );
}

/**
 * One upload → crop → exact-size JPG under a KB limit.
 * `bg` (photo only): KEEP = the photo as it is, a colour = background removed and that colour put behind.
 * `clean` (signature only): paper made white, ink made solid.
 */
function Part({ n, kind, value, onChange, kb, onKb, bg = KEEP, clean = false, help, extra }) {
    const [cut, setCut] = useState(null); // { img (original), canvas | null, error? } for the current photo
    const [result, setResult] = useState(null); // { blob, url, fits }
    const removing = bg !== KEEP;
    const image = value?.image?.img;
    const cutReady = cut && cut.img === image && cut.canvas;

    // Start loading the background remover early.
    useEffect(() => {
        if (removing) warmMatte();
    }, [removing]);

    // Remove the background once per photo (only when a colour is picked).
    const started = useRef(null);
    useEffect(() => {
        if (!removing || !image || started.current === image) return;
        started.current = image;
        setCut({ img: image, canvas: null });
        cutoutWhole(image)
            .then((c) => started.current === image && setCut({ img: image, canvas: c.variant({ fix: false }) }))
            .catch((err) => {
                console.error(err);
                if (started.current === image) {
                    started.current = null; // pick a colour again to retry
                    setCut({ img: image, canvas: null, error: err?.message || "Couldn't remove the background." });
                }
            });
    }, [removing, image]);

    // What is shown and saved: the cut-out on the colour, or the photo itself.
    const cleaned = useMemo(() => (clean && image ? cleanAndTrim(image) : null), [clean, image]);
    const shown = cleaned ?? (removing && cutReady ? cut.canvas : image);
    const fill = removing ? bg : "#ffffff";
    const waiting = removing && value && !cutReady;

    useEffect(() => {
        if (!value || waiting) {
            setResult(null);
            return;
        }
        let stop = false;
        let url = null;
        const t = setTimeout(async () => {
            const canvas = renderEdit(shown, value.edit, kind.w, kind.h, { fit: kind.fit, background: fill });
            const out = await encodeUnder(canvas, kb * 1024);
            if (stop) return;
            url = URL.createObjectURL(out.blob);
            setResult({ blob: out.blob, url, fits: out.fits });
        }, 200);
        return () => {
            stop = true;
            clearTimeout(t);
            if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
        };
    }, [value, kb, kind, shown, fill, waiting]);

    // The crop shows the cut-out when there is one; the stored value always keeps the original photo.
    const slotValue = value && shown !== image ? { ...value, image: { ...value.image, img: shown } } : value;
    const onSlot = (v) => {
        if (!v) onChange(null);
        else if (value && v.image.url === value.image.url) onChange({ ...value, edit: v.edit });
        else onChange(v); // a new photo
    };

    return (
        <Card className="space-y-5 p-5">
            <Step n={n} title={`${kind.title} — ${kind.w} × ${kind.h} px`}>
                <PhotoSlot
                    title={kind.title}
                    value={slotValue}
                    onChange={onSlot}
                    aspect={kind.w / kind.h}
                    guide={kind.guide}
                    fit={kind.fit}
                    maxHeight={kind.h === kind.w ? 360 : 220}
                    background={fill}
                    hint={`Choose the ${kind.title.toLowerCase()} — click, or drag a file here`}
                />
                {waiting && !cut?.error ? (
                    <p className="flex items-center gap-2 text-sm text-muted">
                        <Loader2 className="h-4 w-4 animate-spin" /> Removing the background…
                    </p>
                ) : null}
                {waiting && cut?.error ? (
                    <p className="text-sm text-danger">{cut.error} Pick &quot;Keep original&quot; or try another photo.</p>
                ) : null}
                {value && help ? <p className="text-xs text-muted">{help}</p> : null}
                {extra}
            </Step>

            {value ? (
                <div className="space-y-3 border-t border-line pt-4">
                    <div className="flex flex-wrap items-end gap-4">
                        <Field label="Largest file size (KB)" className="w-44">
                            <NumberInput value={kb} onChange={onKb} min={10} max={2000} integer />
                        </Field>
                        <Button
                            variant="accent"
                            disabled={!result}
                            onClick={() => result && downloadBlob(result.blob, `${kind.file}-${kind.w}x${kind.h}.jpg`)}
                        >
                            <Download className="h-4 w-4" /> Save {kind.title.toLowerCase()} (JPG)
                        </Button>
                    </div>
                    <div className="flex flex-wrap items-center gap-4">
                        <div className="rounded-lg border border-line bg-paper p-2">
                            {result ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img src={result.url} alt={`${kind.title} result`} width={kind.w} height={kind.h} className="block h-auto max-w-full" />
                            ) : (
                                <div style={{ width: kind.w, height: kind.h }} className="max-w-full" />
                            )}
                        </div>
                        <p className="text-sm text-muted">
                            {kind.w} × {kind.h} px · JPG
                            {result ? (
                                <>
                                    {" · "}
                                    <span className={result.fits ? "text-ink-900" : "text-danger"}>{Math.ceil(result.blob.size / 1024)} KB</span>
                                    {result.fits ? null : <span className="block text-danger">Can&apos;t get under {kb} KB — raise the limit.</span>}
                                </>
                            ) : null}
                        </p>
                    </div>
                </div>
            ) : null}
        </Card>
    );
}