// src/components/tools/doc-scan.jsx
"use client";

import { useEffect, useRef, useState } from "react";
import {
    ArrowDown,
    ArrowUp,
    Check,
    Crop,
    Download,
    Eye,
    FileArchive,
    FileText,
    Loader2,
    Maximize,
    Printer,
    RotateCcw,
    RotateCw,
    ScanLine,
    Trash2,
    Wand2,
} from "lucide-react";
import { PDFDocument } from "pdf-lib";
import { SCAN_PX_PER_MM, cleanPage, findPage, pagePaper, scanModes, scanPapers, turnPixels, warpPage } from "@/lib/photo/scan";
import { canvasToBlob, downloadBlob } from "@/lib/photo/export";
import { loadImage, makeCanvas, srcH, srcW } from "@/lib/photo/image";
import { useStoredState } from "@/lib/use-stored";
import { zipFiles } from "@/lib/zip";
import { moveItem } from "@/components/ui/sortable";
import { Button } from "@/components/ui/button";
import { Field, Input, Select } from "@/components/ui/form";
import { Slider, useToast } from "@/components/ui/interactive";
import { Card, Step } from "@/components/ui/misc";
import { FileDrop } from "@/components/ui/file-drop";

let nextId = 1;
const MAX_SIDE = 3600; // bigger photos are made smaller first (a 12 MP phone photo is plenty for 200 DPI)
const MM_TO_PT = 72 / 25.4;
const DEFAULTS = { mode: "magic", paper: "auto", strength: 50, name: "scan" };
const valid = (s) =>
    s &&
    scanModes.some((m) => m.id === s.mode) &&
    scanPapers.some((p) => p.id === s.paper) &&
    typeof s.strength === "number" &&
    typeof s.name === "string";

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Photo → RGBA pixels (≤ MAX_SIDE). */
function pixelsOf(img) {
    const W0 = srcW(img);
    const H0 = srcH(img);
    const s = Math.min(1, MAX_SIDE / Math.max(W0, H0));
    const W = Math.round(W0 * s);
    const H = Math.round(H0 * s);
    const c = makeCanvas(W, H);
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, W, H);
    return { px: ctx.getImageData(0, 0, W, H).data, W, H, s };
}

function toCanvas(px, w, h) {
    const c = makeCanvas(w, h);
    c.getContext("2d").putImageData(new ImageData(px instanceof Uint8ClampedArray ? px : new Uint8ClampedArray(px), w, h), 0, 0);
    return c;
}

const round = (q) => q.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`).join(" ");

export function DocScanTool() {
    const toast = useToast();
    const [settings, setSettings] = useStoredState("doc-scan:settings", DEFAULTS, valid);
    const set = (patch) => setSettings((s) => ({ ...s, ...patch }));
    // light page data in state; pixels and results in a ref (big)
    const [pages, setPages] = useState([]); // { id, name, url, W, H, corners, found, turn, mode }
    const heavy = useRef(new Map()); // id → { src, flatKey, flat, outKey, out, before, paper }
    const [done, setDone] = useState({}); // id → outKey ready (re-render trigger)
    const [selected, setSelected] = useState(null);
    const [editing, setEditing] = useState(null); // { id, corners }
    const [adding, setAdding] = useState(0);
    const [busyOut, setBusyOut] = useState("");
    const working = useRef(false);
    const [wake, setWake] = useState(0);

    const update = (id, patch) => setPages((l) => l.map((p) => (p.id === id ? { ...p, ...patch } : p)));

    const wanted = (p) => {
        const flatKey = `${round(p.corners)}|${settings.paper}`;
        const mode = p.mode ?? settings.mode;
        return { flatKey, outKey: `${flatKey}|${mode}|${settings.strength}|${p.turn}`, mode };
    };

    // work through pages whose result is out of date, one at a time
    useEffect(() => {
        if (working.current) return;
        const next = pages.find((p) => heavy.current.get(p.id)?.outKey !== wanted(p).outKey);
        if (!next) return;
        working.current = true;
        (async () => {
            const h = heavy.current.get(next.id);
            if (!h) {
                working.current = false;
                return;
            }
            try {
                await tick();
                const { flatKey, outKey, mode } = wanted(next);
                if (h.flatKey !== flatKey) {
                    const { px, W, H, s } = h.src;
                    const q = next.corners.map((c) => ({ x: c.x * s, y: c.y * s }));
                    const paper = pagePaper(q, settings.paper, W, H);
                    const w = Math.round(paper.w * SCAN_PX_PER_MM);
                    const hh = Math.round(paper.h * SCAN_PX_PER_MM);
                    h.flat = { px: warpPage(px, W, H, q, w, hh), w, h: hh };
                    h.paper = paper;
                    h.flatKey = flatKey;
                    await tick();
                }
                const { w, h: fh } = h.flat;
                let out = { px: cleanPage(h.flat.px, w, fh, mode, { strength: settings.strength / 100 }), w, h: fh };
                let before = { px: h.flat.px, w, h: fh };
                if (next.turn) {
                    const dir = next.turn === 1 ? 1 : next.turn === 3 ? -1 : 2;
                    out = turnPixels(out.px, out.w, out.h, dir);
                    before = turnPixels(before.px, before.w, before.h, dir);
                }
                h.out = toCanvas(out.px, out.w, out.h);
                h.before = toCanvas(before.px, before.w, before.h);
                h.size = next.turn % 2 ? { w: h.paper.h, h: h.paper.w } : { w: h.paper.w, h: h.paper.h };
                h.outKey = outKey;
                setDone((d) => ({ ...d, [next.id]: outKey }));
            } catch (err) {
                console.error(err);
                toast(`Couldn't scan “${next.name}”.`, "error");
                h.outKey = wanted(next).outKey; // don't loop on it
            } finally {
                working.current = false;
                setWake((x) => x + 1);
            }
        })();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pages, settings, wake]);

    const addFiles = async (files) => {
        setAdding((a) => a + files.length);
        for (const f of files) {
            try {
                const photo = await loadImage(f);
                await tick();
                const src = pixelsOf(photo.img);
                const guess = findPage(src.px, src.W, src.H);
                const corners = guess.corners.map((c) => ({ x: c.x / src.s, y: c.y / src.s }));
                const id = String(nextId++);
                heavy.current.set(id, { src });
                setPages((l) => [
                    ...l,
                    {
                        id,
                        name: f.name.replace(/\.[^.]+$/, ""),
                        url: photo.url,
                        W: srcW(photo.img),
                        H: srcH(photo.img),
                        corners,
                        found: guess.found,
                        turn: 0,
                        mode: null,
                    },
                ]);
                setSelected((s) => s ?? id);
                if (!guess.found) {
                    toast(`“${f.name}”: couldn't find the page's edges — drag the corners.`, "error");
                    setEditing({ id, corners });
                    setSelected(id);
                }
            } catch (err) {
                toast(err.message, "error");
            } finally {
                setAdding((a) => a - 1);
            }
        }
    };

    const remove = (id) => {
        const p = pages.find((x) => x.id === id);
        setPages((l) => l.filter((x) => x.id !== id));
        heavy.current.delete(id);
        if (selected === id) setSelected(pages.find((x) => x.id !== id)?.id ?? null);
        if (editing?.id === id) setEditing(null);
        if (p) setTimeout(() => URL.revokeObjectURL(p.url), 1000);
    };

    const ready = pages.length > 0 && pages.every((p) => done[p.id] === wanted(p).outKey);
    const sel = pages.find((p) => p.id === selected) ?? null;
    const selIndex = pages.findIndex((p) => p.id === selected);
    const results = () => pages.map((p) => ({ p, h: heavy.current.get(p.id) }));
    const base = (settings.name || "scan").trim().replace(/[\\/:*?"<>|]+/g, "-") || "scan";

    const savePdf = async () => {
        setBusyOut("pdf");
        try {
            const pdf = await PDFDocument.create();
            pdf.setTitle(base);
            pdf.setCreator("Shop tools");
            for (const { h } of results()) {
                const jpg = await canvasToBlob(h.out, "image/jpeg", 0.9);
                const img = await pdf.embedJpg(await jpg.arrayBuffer());
                const pw = h.size.w * MM_TO_PT;
                const ph = h.size.h * MM_TO_PT;
                pdf.addPage([pw, ph]).drawImage(img, { x: 0, y: 0, width: pw, height: ph });
            }
            downloadBlob(new Blob([await pdf.save()], { type: "application/pdf" }), `${base}.pdf`);
        } catch (err) {
            console.error(err);
            toast("Couldn't make the PDF.", "error");
        } finally {
            setBusyOut("");
        }
    };

    const saveJpgs = async () => {
        setBusyOut("jpg");
        try {
            const list = results();
            if (list.length === 1) {
                downloadBlob(await canvasToBlob(list[0].h.out, "image/jpeg", 0.92), `${base}.jpg`);
            } else {
                const files = [];
                for (let i = 0; i < list.length; i++)
                    files.push({
                        name: `${base}-${String(i + 1).padStart(2, "0")}.jpg`,
                        blob: await canvasToBlob(list[i].h.out, "image/jpeg", 0.92),
                    });
                downloadBlob(await zipFiles(files), `${base}.zip`);
            }
        } finally {
            setBusyOut("");
        }
    };

    const print = async () => {
        setBusyOut("print");
        try {
            await printScans(results().map(({ h }) => ({ canvas: h.out, size: h.size })));
        } finally {
            setBusyOut("");
        }
    };

    // Ctrl+P prints the scans, not the web page
    const printRef = useRef(print);
    printRef.current = print;
    const readyRef = useRef(ready);
    readyRef.current = ready;
    useEffect(() => {
        const onKey = (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p" && readyRef.current) {
                e.preventDefault();
                printRef.current();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);

    const modeHint = scanModes.find((m) => m.id === settings.mode)?.hint;

    return (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,380px)]">
            <div className="min-w-0 space-y-6">
                <Card className="space-y-4 p-5">
                    <Step n={1} title="Photos of the pages">
                        <FileDrop
                            multiple
                            onFiles={addFiles}
                            title={pages.length ? "Add more pages" : "Drop photos of the pages"}
                            hint="Phone photos of paper on a table — one page per photo, in order. Ctrl+V pastes."
                            compact={pages.length > 0}
                        />
                        {adding > 0 ? (
                            <p className="flex items-center gap-2 text-sm text-muted">
                                <Loader2 className="h-4 w-4 animate-spin" /> Finding the page…
                            </p>
                        ) : null}
                        {pages.length ? (
                            <ol className="flex gap-3 overflow-x-auto pb-1">
                                {pages.map((p, i) => (
                                    <li key={p.id} className="shrink-0">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setSelected(p.id);
                                                if (editing && editing.id !== p.id) setEditing(null);
                                            }}
                                            className={`relative block w-24 overflow-hidden rounded-lg border-2 bg-ink-50 ${p.id === selected ? "border-brand-500" : "border-transparent hover:border-line-strong"
                                                }`}
                                            aria-label={`Page ${i + 1}`}
                                            aria-pressed={p.id === selected}
                                        >
                                            <Thumb canvas={done[p.id] ? heavy.current.get(p.id)?.out : null} url={p.url} />
                                            <span className="absolute left-1 top-1 rounded bg-ink-900/80 px-1.5 text-[11px] font-semibold text-white">
                                                {i + 1}
                                            </span>
                                            {done[p.id] !== wanted(p).outKey ? (
                                                <span className="absolute inset-0 flex items-center justify-center bg-white/50">
                                                    <Loader2 className="h-5 w-5 animate-spin text-ink-800" />
                                                </span>
                                            ) : null}
                                        </button>
                                    </li>
                                ))}
                            </ol>
                        ) : null}
                    </Step>
                </Card>

                {sel ? (
                    <Card className="space-y-4 p-5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="text-sm font-semibold text-ink-900">
                                Page {selIndex + 1} of {pages.length}
                                <span className="ml-2 font-normal text-muted">{sel.name}</span>
                            </h3>
                            {!editing ? (
                                <div className="flex flex-wrap gap-1.5">
                                    <Button size="sm" variant="outline" onClick={() => setEditing({ id: sel.id, corners: sel.corners })}>
                                        <Crop className="h-4 w-4" /> Corners
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        onClick={() => update(sel.id, { turn: (sel.turn + 3) % 4 })}
                                        aria-label="Turn left"
                                    >
                                        <RotateCcw className="h-4 w-4" />
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        onClick={() => update(sel.id, { turn: (sel.turn + 1) % 4 })}
                                        aria-label="Turn right"
                                    >
                                        <RotateCw className="h-4 w-4" />
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={selIndex <= 0}
                                        onClick={() => setPages((l) => moveItem(l, selIndex, selIndex - 1))}
                                        aria-label="Move earlier"
                                    >
                                        <ArrowUp className="h-4 w-4" />
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={selIndex >= pages.length - 1}
                                        onClick={() => setPages((l) => moveItem(l, selIndex, selIndex + 1))}
                                        aria-label="Move later"
                                    >
                                        <ArrowDown className="h-4 w-4" />
                                    </Button>
                                    <Button size="sm" variant="ghost" onClick={() => remove(sel.id)}>
                                        <Trash2 className="h-4 w-4" /> Remove
                                    </Button>
                                </div>
                            ) : null}
                        </div>

                        {editing && editing.id === sel.id ? (
                            <div className="space-y-3">
                                <p className="text-sm text-muted">
                                    Drag the 4 corner dots onto the page&apos;s corners (the side dots move a whole side). A magnifier shows where
                                    the dot is.
                                </p>
                                <CornerEditor
                                    url={sel.url}
                                    W={sel.W}
                                    H={sel.H}
                                    corners={editing.corners}
                                    onChange={(corners) => setEditing({ ...editing, corners })}
                                />
                                <div className="flex flex-wrap gap-2">
                                    <Button
                                        size="sm"
                                        variant="accent"
                                        onClick={() => {
                                            update(sel.id, { corners: editing.corners, found: true });
                                            setEditing(null);
                                        }}
                                    >
                                        <Check className="h-4 w-4" /> Done
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        onClick={() => {
                                            const h = heavy.current.get(sel.id);
                                            const g = findPage(h.src.px, h.src.W, h.src.H);
                                            setEditing({ ...editing, corners: g.corners.map((c) => ({ x: c.x / h.src.s, y: c.y / h.src.s })) });
                                            if (!g.found) toast("Couldn't find the page's edges by itself.", "error");
                                        }}
                                    >
                                        <Wand2 className="h-4 w-4" /> Find again
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        onClick={() =>
                                            setEditing({
                                                ...editing,
                                                corners: [
                                                    { x: 0, y: 0 },
                                                    { x: sel.W, y: 0 },
                                                    { x: sel.W, y: sel.H },
                                                    { x: 0, y: sel.H },
                                                ],
                                            })
                                        }
                                    >
                                        <Maximize className="h-4 w-4" /> Whole photo
                                    </Button>
                                    <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                                        Cancel
                                    </Button>
                                </div>
                            </div>
                        ) : (
                            <PageView
                                key={sel.id}
                                h={done[sel.id] ? heavy.current.get(sel.id) : null}
                                stamp={done[sel.id]}
                                stale={done[sel.id] !== wanted(sel).outKey}
                            />
                        )}

                        {!editing ? (
                            <Field label="Look of this page" htmlFor="ds-page-mode" className="max-w-xs">
                                <Select
                                    id="ds-page-mode"
                                    value={sel.mode ?? ""}
                                    onChange={(e) => update(sel.id, { mode: e.target.value || null })}
                                >
                                    <option value="">Same as all pages ({scanModes.find((m) => m.id === settings.mode)?.label})</option>
                                    {scanModes.map((m) => (
                                        <option key={m.id} value={m.id}>
                                            {m.label}
                                        </option>
                                    ))}
                                </Select>
                            </Field>
                        ) : null}
                    </Card>
                ) : null}
            </div>

            <div className="min-w-0">
                <Card className="space-y-5 p-5 lg:sticky lg:top-6">
                    <Step n={2} title="Scan look">
                        <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="Scan look">
                            {scanModes.map((m) => (
                                <button
                                    key={m.id}
                                    type="button"
                                    role="radio"
                                    aria-checked={settings.mode === m.id}
                                    onClick={() => set({ mode: m.id })}
                                    className={`rounded-lg border px-2.5 py-2 text-left text-xs font-medium ${settings.mode === m.id
                                            ? "border-brand-500 bg-brand-500/10 text-ink-900"
                                            : "border-line text-ink-700 hover:bg-ink-50"
                                        }`}
                                >
                                    {m.label}
                                </button>
                            ))}
                        </div>
                        {modeHint ? <p className="text-xs text-muted">{modeHint}</p> : null}
                        {settings.mode !== "original" ? (
                            <Slider
                                label="Text darkness"
                                value={settings.strength}
                                onChange={(strength) => set({ strength })}
                                min={0}
                                max={100}
                                step={5}
                                defaultValue={DEFAULTS.strength}
                            />
                        ) : null}
                    </Step>

                    <Step n={3} title="Paper">
                        <Field
                            htmlFor="ds-paper"
                            hint="Auto picks A4, Legal or Letter when the page is that shape; anything else keeps its own shape."
                        >
                            <Select id="ds-paper" value={settings.paper} onChange={(e) => set({ paper: e.target.value })}>
                                {scanPapers.map((p) => (
                                    <option key={p.id} value={p.id}>
                                        {p.label}
                                    </option>
                                ))}
                            </Select>
                        </Field>
                    </Step>

                    <Step n={4} title="Save or print">
                        <Field label="File name" htmlFor="ds-name">
                            <Input id="ds-name" value={settings.name} onChange={(e) => set({ name: e.target.value })} />
                        </Field>
                        <div className="grid gap-2">
                            <Button variant="accent" onClick={savePdf} disabled={!ready || !!busyOut}>
                                <FileText className="h-4 w-4" />{" "}
                                {busyOut === "pdf" ? "Making PDF…" : `Download PDF${pages.length > 1 ? ` (${pages.length} pages)` : ""}`}
                            </Button>
                            <Button variant="outline" onClick={print} disabled={!ready || !!busyOut}>
                                <Printer className="h-4 w-4" /> Print
                            </Button>
                            <Button variant="outline" onClick={saveJpgs} disabled={!ready || !!busyOut}>
                                {pages.length > 1 ? <FileArchive className="h-4 w-4" /> : <Download className="h-4 w-4" />}
                                {busyOut === "jpg" ? "Saving…" : pages.length > 1 ? "Save as JPG (ZIP)" : "Save as JPG"}
                            </Button>
                        </div>
                        <p className="text-xs text-subtle">
                            {pages.length && !ready ? "Scanning… the buttons work when every page is ready. " : ""}
                            Each page prints at its real paper size: set the print dialog to &quot;Actual size&quot; / 100 %, margins
                            &quot;None&quot;. Ctrl+P prints the scans.
                        </p>
                    </Step>
                </Card>
            </div>
        </div>
    );
}

/** Small picture of a page: the scan when ready, else the photo. */
function Thumb({ canvas, url }) {
    const ref = useRef(null);
    useEffect(() => {
        const c = ref.current;
        if (!c || !canvas) return;
        const s = 96 / canvas.width;
        c.width = 96;
        c.height = Math.round(canvas.height * s);
        const ctx = c.getContext("2d");
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(canvas, 0, 0, c.width, c.height);
    }, [canvas]);
    if (!canvas)
        return (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={url} alt="" className="block h-32 w-24 object-cover" />
        );
    return <canvas ref={ref} className="block w-24 bg-white" />;
}

/** The scanned page, big; hold "Photo" to compare with the flattened photo. */
function PageView({ h, stamp, stale }) {
    const ref = useRef(null);
    const [peek, setPeek] = useState(false);
    useEffect(() => {
        const c = ref.current;
        if (!c || !h) return;
        const src = peek ? h.before : h.out;
        const s = Math.min(1, 1100 / src.width);
        c.width = Math.round(src.width * s);
        c.height = Math.round(src.height * s);
        const ctx = c.getContext("2d");
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(src, 0, 0, c.width, c.height);
    }, [h, stamp, peek]);
    if (!h)
        return (
            <div className="flex aspect-[3/4] w-full items-center justify-center rounded-lg bg-ink-50 text-sm text-muted">
                <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Scanning…
            </div>
        );
    return (
        <div className="space-y-2">
            <div className="relative mx-auto max-w-[640px]">
                <canvas
                    ref={ref}
                    className="block w-full bg-white shadow-[0_0_0_1px_var(--color-line-strong),0_8px_24px_rgba(12,16,34,0.08)]"
                    aria-label="Scanned page"
                />
                {stale ? (
                    <span className="absolute right-2 top-2 flex items-center gap-1 rounded bg-ink-900/80 px-2 py-1 text-xs text-white">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Updating…
                    </span>
                ) : null}
            </div>
            <div className="flex justify-center">
                <Button
                    size="sm"
                    variant="ghost"
                    onPointerDown={() => setPeek(true)}
                    onPointerUp={() => setPeek(false)}
                    onPointerLeave={() => setPeek(false)}
                    onKeyDown={(e) => (e.key === " " || e.key === "Enter") && setPeek(true)}
                    onKeyUp={() => setPeek(false)}
                >
                    <Eye className="h-4 w-4" /> Hold to see the photo
                </Button>
            </div>
            <p className="text-center text-xs text-subtle">
                {Math.round(h.size.w)} × {Math.round(h.size.h)} mm
                {h.paper.id !== "own" ? ` · ${scanPapers.find((p) => p.id === h.paper.id)?.label}` : ""}
            </p>
        </div>
    );
}

/**
 * The photo with the page outline: 4 corner dots and 4 side dots (move a whole side), mouse and touch. While a dot is
 * dragged a magnifier shows the photo around it (3×), so the corner can be put exactly on the paper's tip.
 */
function CornerEditor({ url, W, H, corners, onChange }) {
    const svgRef = useRef(null);
    const loupeRef = useRef(null);
    const imgRef = useRef(null);
    const drag = useRef(null); // { kind: "c" | "s", i, last }
    const [active, setActive] = useState(null); // point being dragged (photo px) + side of the loupe
    const r = Math.max(W, H) * 0.016;

    const toImage = (ev) => {
        const rect = svgRef.current.getBoundingClientRect();
        return {
            x: Math.min(W, Math.max(0, ((ev.clientX - rect.left) / rect.width) * W)),
            y: Math.min(H, Math.max(0, ((ev.clientY - rect.top) / rect.height) * H)),
        };
    };
    const start = (kind, i) => (ev) => {
        ev.preventDefault();
        svgRef.current.setPointerCapture(ev.pointerId);
        const p = toImage(ev);
        drag.current = { kind, i, last: p };
        setActive(kind === "c" ? corners[i] : p);
    };
    const onMove = (ev) => {
        const d = drag.current;
        if (!d) return;
        const p = toImage(ev);
        if (d.kind === "c") {
            onChange(corners.map((c, j) => (j === d.i ? p : c)));
            setActive(p);
        } else {
            const dx = p.x - d.last.x;
            const dy = p.y - d.last.y;
            d.last = p;
            const a = d.i;
            const b = (d.i + 1) % 4;
            onChange(
                corners.map((c, j) =>
                    j === a || j === b ? { x: Math.min(W, Math.max(0, c.x + dx)), y: Math.min(H, Math.max(0, c.y + dy)) } : c,
                ),
            );
            setActive(p);
        }
    };
    const onUp = () => {
        drag.current = null;
        setActive(null);
    };

    // magnifier
    useEffect(() => {
        const c = loupeRef.current;
        const img = imgRef.current;
        if (!c || !img || !active) return;
        const size = c.width;
        const zoom = 3 * (img.getBoundingClientRect().width / W); // 3× what is on screen
        const span = size / zoom;
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#111";
        ctx.fillRect(0, 0, size, size);
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, active.x - span / 2, active.y - span / 2, span, span, 0, 0, size, size);
        ctx.strokeStyle = "#3b5cf0";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(size / 2, 0);
        ctx.lineTo(size / 2, size);
        ctx.moveTo(0, size / 2);
        ctx.lineTo(size, size / 2);
        ctx.stroke();
    }, [active, W]);

    const sides = [0, 1, 2, 3].map((i) => {
        const a = corners[i];
        const b = corners[(i + 1) % 4];
        return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    });
    // the magnifier sits in the corner away from the finger
    const loupeLeft = active ? active.x > W / 2 : false;
    const loupeTop = active ? active.y > H / 2 : true;

    return (
        <div
            className="relative mx-auto w-full overflow-hidden rounded-lg bg-ink-900"
            style={{ aspectRatio: `${W} / ${H}`, maxWidth: `${(560 * W) / H}px` }}
        >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img ref={imgRef} src={url} alt="" className="block h-full w-full select-none" draggable={false} />
            <svg
                ref={svgRef}
                viewBox={`0 0 ${W} ${H}`}
                preserveAspectRatio="none"
                className="absolute inset-0 h-full w-full touch-none"
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={onUp}
            >
                <path
                    d={`M0 0H${W}V${H}H0Z M${corners.map((p) => `${p.x} ${p.y}`).join(" L")}Z`}
                    fill="rgba(12,16,34,0.45)"
                    fillRule="evenodd"
                />
                <polygon points={corners.map((p) => `${p.x},${p.y}`).join(" ")} fill="none" stroke="#3b5cf0" strokeWidth={r * 0.28} />
                {sides.map((p, i) => (
                    <circle
                        key={`s${i}`}
                        cx={p.x}
                        cy={p.y}
                        r={r * 0.7}
                        fill="#3b5cf0"
                        stroke="#fff"
                        strokeWidth={r * 0.25}
                        className="cursor-move"
                        onPointerDown={start("s", i)}
                        aria-label={`Side ${i + 1}`}
                    />
                ))}
                {corners.map((p, i) => (
                    <circle
                        key={`c${i}`}
                        cx={p.x}
                        cy={p.y}
                        r={r}
                        fill="rgba(255,255,255,0.85)"
                        stroke="#3b5cf0"
                        strokeWidth={r * 0.3}
                        className="cursor-grab"
                        onPointerDown={start("c", i)}
                        aria-label={`Corner ${i + 1}`}
                    />
                ))}
            </svg>
            {active ? (
                <canvas
                    ref={loupeRef}
                    width={132}
                    height={132}
                    className={`pointer-events-none absolute h-[132px] w-[132px] rounded-full border-2 border-white shadow-lg ${loupeTop ? "top-2" : "bottom-2"
                        } ${loupeLeft ? "left-2" : "right-2"}`}
                    aria-hidden="true"
                />
            ) : null}
            <span className="pointer-events-none absolute bottom-2 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded bg-ink-900/70 px-2 py-0.5 text-[11px] text-white">
                <ScanLine className="h-3 w-3" /> Page outline
            </span>
        </div>
    );
}

/** Print every page at its own paper size (Chrome named pages), through a hidden frame. */
async function printScans(list) {
    const urls = await Promise.all(
        list.map(async ({ canvas }) => URL.createObjectURL(await canvasToBlob(canvas, "image/jpeg", 0.92))),
    );
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
    document.body.appendChild(frame);
    const sizes = list.map(({ size }) => `${size.w.toFixed(1)}mm ${size.h.toFixed(1)}mm`);
    const doc = frame.contentDocument;
    doc.open();
    doc.write(`<!doctype html><html><head><title>Scan</title><style>
    @page { size: ${sizes[0]}; margin: 0; }
    ${sizes.map((s, i) => `@page p${i} { size: ${s}; margin: 0; } .p${i} { page: p${i}; }`).join("\n")}
    html, body { margin: 0; padding: 0; }
    img { display: block; break-after: page; page-break-after: always; }
    img:last-child { break-after: auto; page-break-after: auto; }
  </style></head><body>${list
            .map(
                ({ size }, i) =>
                    `<img class="p${i}" src="${urls[i]}" style="width:${size.w.toFixed(1)}mm;height:${size.h.toFixed(1)}mm" alt="">`,
            )
            .join("")}</body></html>`);
    doc.close();
    await Promise.all(
        [...doc.images].map((img) => (img.complete ? Promise.resolve() : new Promise((r) => ((img.onload = r), (img.onerror = r))))),
    );
    const cleanup = () => {
        urls.forEach((u) => URL.revokeObjectURL(u));
        frame.remove();
    };
    frame.contentWindow.addEventListener("afterprint", () => setTimeout(cleanup, 500));
    setTimeout(cleanup, 5 * 60_000);
    frame.contentWindow.focus();
    frame.contentWindow.print();
}