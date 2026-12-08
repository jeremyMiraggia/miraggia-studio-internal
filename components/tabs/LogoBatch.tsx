'use client'
/**
 * Onglet 🏷 Logo — mode BATCH.
 * On dépose un dossier qui contient des sous-dossiers. Dans chaque sous-dossier : UN OU PLUSIEURS visuels + les photos
 * zoomées des vrais logos (communs à tous les visuels du dossier). Tri automatique visuel / logo (modifiable d'un clic) :
 * nom contenant « logo » → logo ; sinon images de mêmes dimensions que la plus grande → visuels ; sinon la plus grande = le visuel.
 * Pour chaque visuel et chaque logo : Gemini le localise, Gemini Pro Image le redessine sur un recadrage, puis seule la
 * zone du logo est recollée (bords adoucis). Chaque <visuel>_logos_corriges.jpg est écrit dans le sous-dossier
 * (Chrome / Edge), sinon proposé en ZIP. Un logo absent d'un visuel est simplement sauté pour ce visuel.
 */
import { useRef, useState } from 'react'
import { upload } from '@vercel/blob/client'
import JSZip from 'jszip'

const IMG_RE = /\.(jpe?g|png|webp)$/i
const OUT_SUFFIX = '_logos_corriges'
const stem = (name: string) => name.replace(/\.[^.]+$/, '')
/** Fichier déjà corrigé par le batch (…_logos_corriges.jpg) : c'est un visuel, qu'on peut recorriger. */
const OUT_RE = new RegExp(`^(.*)${OUT_SUFFIX}(?:_(\d+))?$`)
/** Fichier déjà corrigé par le batch (…_logos_corriges.jpg, …_logos_corriges_2.jpg…) : c'est un visuel, qu'on peut recorriger. */
const isOutput = (name: string) => OUT_RE.test(stem(name))
/** Nom de l'original et numéro de version : X → [X, 0] ; X_logos_corriges → [X, 1] ; X_logos_corriges_3 → [X, 3]. */
const version = (name: string): [string, number] => {
  const m = stem(name).match(OUT_RE)
  return m ? [m[1], m[2] ? +m[2] : 1] : [stem(name), 0]
}
const outFileName = (base: string, n: number) => `${base}${OUT_SUFFIX}${n > 1 ? `_${n}` : ''}.jpg`
const CONCURRENCY = 2

type LogoLog = { visual: string; ref: string; description?: string; before?: string; after?: string; error?: string; skipped?: boolean }
type Out = { visual: string; name: string; blob: Blob; saved: boolean }
type Job = {
  id: number; name: string; dir?: FileSystemDirectoryHandle; files: File[]
  isVisual: boolean[]; sel: boolean[]; thumbs: string[]; dims: string[]
  status: 'attente' | 'en cours' | 'ok' | 'erreur'; step?: string
  logos: LogoLog[]; cost: number; outs: Out[]; error?: string
}

/** Tri visuel / logo d'un dossier (true = visuel). */
function classify(files: File[], sizes: { w: number; h: number }[]): boolean[] {
  const n = files.length
  // « _logos_corriges » contient « logo » : on l'ignore pour ne pas prendre un visuel corrigé pour un logo
  const named = files.map(f => !isOutput(f.name) && /logo/i.test(f.name))
  if (named.some(Boolean) && !named.every(Boolean)) return named.map(x => !x)
  const area = sizes.map(s => s.w * s.h), maxA = Math.max(...area)
  const big = (i: number) => area[i] >= 0.25 * maxA
  const top = area.indexOf(maxA)
  const groupBy = (key: (i: number) => string) => {
    const g = new Map<string, number[]>()
    for (let i = 0; i < n; i++) if (big(i)) g.set(key(i), [...(g.get(key(i)) ?? []), i])
    // le groupe doit contenir la plus grande image (sinon deux photos de logo de même taille passeraient pour des visuels)
    return [...g.values()].filter(v => v.length >= 2 && v.length < n && v.includes(top)).sort((a, b) => b.length - a.length)[0]
  }
  const grp = groupBy(i => `${sizes[i].w}x${sizes[i].h}`) ?? groupBy(i => (sizes[i].w / sizes[i].h).toFixed(2))
  if (grp) return Array.from({ length: n }, (_, i) => grp.includes(i))
  return Array.from({ length: n }, (_, i) => i === top)
}

/* ---------------- lecture des dossiers ---------------- */

async function readHandle(dir: FileSystemDirectoryHandle, path: string, acc: { name: string; dir?: FileSystemDirectoryHandle; files: File[] }[]) {
  const files: File[] = []
  for await (const h of (dir as any).values() as AsyncIterable<FileSystemHandle>) {
    if (h.kind === 'file' && IMG_RE.test(h.name)) files.push(await (h as FileSystemFileHandle).getFile())
    else if (h.kind === 'directory') await readHandle(h as FileSystemDirectoryHandle, path ? `${path}/${h.name}` : h.name, acc)
  }
  if (files.length) acc.push({ name: path || dir.name, dir, files })
}

const entryFile = (e: any) => new Promise<File>((res, rej) => e.file(res, rej))
const entryList = (e: any) => new Promise<any[]>((res, rej) => {
  const r = e.createReader(), all: any[] = []
  const next = () => r.readEntries((b: any[]) => (b.length ? (all.push(...b), next()) : res(all)), rej)
  next()
})
async function readEntry(dir: any, path: string, acc: { name: string; files: File[] }[]) {
  const files: File[] = []
  for (const e of await entryList(dir)) {
    if (e.isFile && IMG_RE.test(e.name)) files.push(await entryFile(e))
    else if (e.isDirectory) await readEntry(e, path ? `${path}/${e.name}` : e.name, acc)
  }
  if (files.length) acc.push({ name: path || dir.name, files })
}

/* ---------------- images ---------------- */

const loadBitmap = (b: Blob) => createImageBitmap(b)
const toBlob = (c: HTMLCanvasElement, type = 'image/jpeg', q = 0.92) =>
  new Promise<Blob>((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('Export canvas impossible'))), type, q))
function canvasOf(w: number, h: number) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c }
function scaled(src: CanvasImageSource & { width: number; height: number }, maxSide: number) {
  const s = Math.min(1, maxSide / Math.max(src.width, src.height))
  const c = canvasOf(Math.round(src.width * s), Math.round(src.height * s))
  c.getContext('2d')!.drawImage(src, 0, 0, c.width, c.height)
  return c
}
function thumb(src: HTMLCanvasElement, x: number, y: number, w: number, h: number) {
  const s = Math.min(260 / w, 180 / h, 4)
  const c = canvasOf(Math.round(w * s), Math.round(h * s))
  c.getContext('2d')!.drawImage(src, x, y, w, h, 0, 0, c.width, c.height)
  return c.toDataURL('image/jpeg', 0.85)
}

const dataUrl = (b: Blob) => new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result as string); r.onerror = rej; r.readAsDataURL(b) })
/** Image ≤ 1,4 Mo : envoyée dans la requête (data URL, limite Vercel 4,5 Mo par requête) ; au-delà : Vercel Blob. */
const up = async (b: Blob, name: string) => b.size <= 1.4e6 ? dataUrl(b) :
  (await upload(`logo-batch-inputs/${Date.now()}-${name}`, b, { access: 'public', handleUploadUrl: '/api/blob-upload', contentType: b.type || 'image/jpeg' })).url

async function api(payload: Record<string, unknown>) {
  const r = await fetch('/api/studio/logo-batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
  const text = await r.text()
  let j: any
  try { j = JSON.parse(text) } catch { throw new Error(`HTTP ${r.status} : ${text.replace(/<[^>]+>/g, ' ').trim().slice(0, 160)}`) }
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { cost: j.cost ?? 0 })
  return j
}

/* ---------------- composant ---------------- */

export default function LogoBatch() {
  const [jobs, setJobs] = useState<Job[]>([])
  const [roots, setRoots] = useState<FileSystemDirectoryHandle[]>([])
  const [busy, setBusy] = useState(false)
  const [over, setOver] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const jobsRef = useRef<Job[]>([])
  const patch = (id: number, p: Partial<Job> | ((j: Job) => Partial<Job>)) => {
    jobsRef.current = jobsRef.current.map(j => (j.id === id ? { ...j, ...(typeof p === 'function' ? p(j) : p) } : j))
    setJobs(jobsRef.current)
  }

  const setFolders = async (list: { name: string; dir?: FileSystemDirectoryHandle; files: File[] }[], hs: FileSystemDirectoryHandle[]) => {
    for (const j of jobsRef.current) j.thumbs.forEach(u => URL.revokeObjectURL(u))
    const sorted = list.filter(f => f.files.length >= 2).sort((a, b) => a.name.localeCompare(b.name, 'fr', { numeric: true }))
    const js: Job[] = []
    for (const [i, f] of sorted.entries()) {
      const files = [...f.files].sort((a, b) => a.name.localeCompare(b.name, 'fr', { numeric: true }))
      const sizes = await Promise.all(files.map(async x => { const b = await loadBitmap(x); const s = { w: b.width, h: b.height }; b.close(); return s }))
      const isVisual = classify(files, sizes)
      // plusieurs versions du même visuel (original, _logos_corriges, _logos_corriges_2…) : seule la plus récente est cochée
      const latest = new Map<string, number>()
      for (const x of files) { const [b, n] = version(x.name); latest.set(b, Math.max(latest.get(b) ?? -1, n)) }
      const sel = isVisual.map((v, k) => { const [b, n] = version(files[k].name); return v && latest.get(b) === n })
      js.push({ id: i, name: f.name, dir: f.dir, files, isVisual, sel, thumbs: files.map(x => URL.createObjectURL(x)),
        dims: sizes.map(s => `${s.w}×${s.h}`), status: 'attente', logos: [], cost: 0, outs: [] })
    }
    const ignored = list.filter(f => f.files.length < 2).map(f => f.name)
    jobsRef.current = js; setJobs(js); setRoots(hs)
    setError(!js.length ? 'Aucun dossier exploitable : il faut dans chaque dossier le visuel + au moins une photo de logo.'
      : ignored.length ? `Ignoré (une seule image) : ${ignored.join(', ')}` : null)
  }

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault(); setOver(false)
    if (busy) return
    const items = Array.from(e.dataTransfer.items).filter(i => i.kind === 'file')
    // À appeler de façon synchrone dans le gestionnaire de drop (sinon les items sont vidés).
    const handles = items.map(i => ((i as any).getAsFileSystemHandle ? (i as any).getAsFileSystemHandle() as Promise<FileSystemHandle | null> : null))
    const entries = items.map(i => i.webkitGetAsEntry?.())
    try {
      const acc: { name: string; dir?: FileSystemDirectoryHandle; files: File[] }[] = []
      const hs: FileSystemDirectoryHandle[] = []
      for (let k = 0; k < items.length; k++) {
        const h = await handles[k]?.catch(() => null)
        if (h?.kind === 'directory') { hs.push(h as FileSystemDirectoryHandle); await readHandle(h as FileSystemDirectoryHandle, '', acc) }
        else if (entries[k]?.isDirectory) await readEntry(entries[k], '', acc)
      }
      if (!acc.length) { setError('Dépose un dossier (pas des fichiers isolés).'); return }
      await setFolders(acc, hs)
    } catch (err: any) { setError(`Lecture du dossier : ${err?.message ?? err}`) }
  }

  const pick = async () => {
    try {
      const dir: FileSystemDirectoryHandle = await (window as any).showDirectoryPicker({ mode: 'readwrite' })
      const acc: { name: string; dir?: FileSystemDirectoryHandle; files: File[] }[] = []
      await readHandle(dir, '', acc)
      await setFolders(acc, [dir])
    } catch (err: any) { if (err?.name !== 'AbortError') setError(`Lecture du dossier : ${err?.message ?? err}`) }
  }

  /* ---------------- traitement d'un dossier ---------------- */
  const processJob = async (job: Job, writable: boolean) => {
    const cur0 = jobsRef.current.find(j => j.id === job.id)!
    // seuls les visuels cochés sont (re)faits ; les résultats des autres visuels du dossier sont conservés
    const todo = new Set(cur0.files.filter((_, i) => cur0.isVisual[i] && cur0.sel[i]).map(f => f.name))
    patch(job.id, j => ({ status: 'en cours', step: 'Lecture des images…', error: undefined,
      logos: j.logos.filter(l => !todo.has(l.visual)), outs: j.outs.filter(o => !todo.has(o.visual)) }))
    try {
      const cur = jobsRef.current.find(j => j.id === job.id)!
      const visuals = cur.files.filter((_, i) => cur.isVisual[i] && cur.sel[i])
      const refs = cur.files.filter((_, i) => !cur.isVisual[i])
      if (!visuals.length) throw new Error('Aucun visuel coché.')
      if (!refs.length) throw new Error('Aucun logo : clique sur une vignette pour la marquer « logo ».')
      // chaque logo n'est envoyé qu'une fois pour tous les visuels du dossier
      const refUrls = new Map<File, Promise<string>>()
      const refUrl = (f: File) => {
        let p = refUrls.get(f)
        if (!p) { p = loadBitmap(f).then(bm => toBlob(scaled(bm, 1536), 'image/jpeg', 0.92)).then(b => up(b, 'logo.jpg')); refUrls.set(f, p) }
        return p
      }
      let failures = 0

      for (const [vi, visualFile] of visuals.entries()) {
        const vtag = visuals.length > 1 ? `visuel ${vi + 1}/${visuals.length} · ` : ''
        const vb = await loadBitmap(visualFile)
        const W = vb.width, H = vb.height
        const main = canvasOf(W, H), mctx = main.getContext('2d')!
        mctx.drawImage(vb, 0, 0); vb.close()
        let fixed = 0

        for (const [k, ref] of refs.entries()) {
          const log: LogoLog = { visual: visualFile.name, ref: ref.name }
          const pushLog = () => patch(job.id, j => ({ logos: [...j.logos.filter(l => !(l.visual === log.visual && l.ref === log.ref)), { ...log }] }))
          const tag = `${vtag}logo ${k + 1}/${refs.length} (${ref.name})`
          try {
            patch(job.id, { step: `${tag} : envoi…` })
            const [visualUrl, rUrl] = await Promise.all([
              toBlob(scaled(main, 2048), 'image/jpeg', 0.9).then(b => up(b, 'visuel.jpg')),
              refUrl(ref),
            ])
            patch(job.id, { step: `${tag} : localisation…` })
            let loc: any
            try { loc = await api({ action: 'locate', visualUrl, refUrl: rUrl }) } catch (e: any) {
              if (e?.cost) patch(job.id, j => ({ cost: j.cost + e.cost }))
              if (/introuvable/i.test(e?.message ?? '')) { log.skipped = true; pushLog(); continue }
              throw Object.assign(e, { cost: 0 })
            }
            patch(job.id, j => ({ cost: j.cost + (loc.cost ?? 0) }))
            log.description = loc.description
            const [nx0, ny0, nx1, ny1] = loc.box as number[]
            const x0 = nx0 * W, y0 = ny0 * H, x1 = nx1 * W, y1 = ny1 * H, bw = x1 - x0, bh = y1 - y0
            if (bw < 2 || bh < 2) throw new Error('zone du logo vide')
            const side = Math.round(Math.min(Math.max(4 * Math.max(bw, bh), 400), W, H))
            const L = Math.round(Math.min(Math.max((x0 + x1) / 2 - side / 2, 0), W - side))
            const T = Math.round(Math.min(Math.max((y0 + y1) / 2 - side / 2, 0), H - side))
            const pad = 0.25 * Math.max(bw, bh) + 6
            const zx = Math.max(0, Math.round(x0 - 2 * pad)), zy = Math.max(0, Math.round(y0 - 2 * pad))
            const zw = Math.min(W - zx, Math.round(bw + 4 * pad)), zh = Math.min(H - zy, Math.round(bh + 4 * pad))
            log.before = thumb(main, zx, zy, zw, zh); pushLog()

            patch(job.id, { step: `${tag} : correction Gemini (30 s à 1 min)…` })
            const crop = canvasOf(1024, 1024)
            crop.getContext('2d')!.drawImage(main, L, T, side, side, 0, 0, 1024, 1024)
            const cropUrl = await up(await toBlob(crop, 'image/jpeg', 0.95), 'crop.jpg')
            const ed = await api({ action: 'edit', cropUrl, refUrl: rUrl })
            patch(job.id, j => ({ cost: j.cost + (ed.cost ?? 0) }))
            const edited = await loadBitmap(await fetch(ed.image).then(r => r.blob()))

            // recollage : seule la boîte du logo (élargie) est reprise, bords adoucis
            const tmp = canvasOf(side, side), tctx = tmp.getContext('2d')!
            tctx.drawImage(edited, 0, 0, side, side)
            const mask = canvasOf(side, side), mk = mask.getContext('2d')!
            mk.filter = `blur(${Math.max(3, pad / 4)}px)`
            mk.fillStyle = '#fff'
            mk.fillRect(x0 - L - pad, y0 - T - pad, bw + 2 * pad, bh + 2 * pad)
            tctx.globalCompositeOperation = 'destination-in'
            tctx.drawImage(mask, 0, 0)
            mctx.drawImage(tmp, L, T)
            log.after = thumb(main, zx, zy, zw, zh); pushLog()
            fixed++
          } catch (e: any) {
            if (e?.cost) patch(job.id, j => ({ cost: j.cost + e.cost }))
            log.error = e?.message ?? String(e); pushLog(); failures++
          }
        }

        if (!fixed) continue
        patch(job.id, { step: `${vtag}enregistrement…` })
        // jamais d'écrasement : X_logos_corriges.jpg, puis X_logos_corriges_2.jpg, _3…
        const [base] = version(visualFile.name)
        const taken = new Set([...cur.files.map(f => stem(f.name)), ...jobsRef.current.find(j => j.id === job.id)!.outs.map(o => stem(o.name))])
        const exists = async (name: string) => {
          if (taken.has(stem(name))) return true
          if (!writable || !job.dir) return false
          try { await job.dir.getFileHandle(name); return true } catch { return false }
        }
        let n = 1
        while (await exists(outFileName(base, n))) n++
        const outName = outFileName(base, n)
        const blob = await toBlob(main, 'image/jpeg', 0.95)
        let saved = false
        if (writable && job.dir) {
          try {
            const fh = await job.dir.getFileHandle(outName, { create: true })
            const w = await (fh as any).createWritable(); await w.write(blob); await w.close()
            saved = true
          } catch { /* repli : téléchargement */ }
        }
        // visuel fait : décoché (recocher pour le refaire)
        patch(job.id, j => ({ outs: [...j.outs, { visual: visualFile.name, name: outName, blob, saved }],
          sel: j.sel.map((x, i) => (j.files[i] === visualFile ? false : x)) }))
      }

      const fin = jobsRef.current.find(j => j.id === job.id)!
      const outs = fin.outs, nbV = fin.isVisual.filter(Boolean).length
      if (!outs.length) throw new Error('Aucun logo corrigé.')
      const partial = outs.length < nbV || failures > 0
      patch(job.id, { status: 'ok', step: undefined, error: partial ? `${outs.length}/${nbV} visuel(s) corrigé(s)${failures ? `, ${failures} logo(s) en erreur` : ''}` : undefined })
    } catch (e: any) {
      patch(job.id, { status: 'erreur', step: undefined, error: e?.message ?? String(e) })
    }
  }

  const run = async (only?: number[]) => {
    setBusy(true); setError(null)
    let writable = false
    try {
      if (roots.length) {
        const states = await Promise.all(roots.map(r => (r as any).requestPermission?.({ mode: 'readwrite' }).catch(() => 'denied')))
        writable = states.every(s => s === 'granted')
        if (!writable) setError('Écriture dans le dossier refusée : les résultats seront à télécharger (ZIP).')
      }
      if (only) for (const id of only) patch(id, j => ({ sel: [...j.isVisual] }))
      const queue = jobsRef.current.filter(j => (!only || only.includes(j.id)) && j.sel.some((x, i) => x && j.isVisual[i]))
      const worker = async () => { for (let j = queue.shift(); j; j = queue.shift()) await processJob(j, writable) }
      await Promise.all(Array.from({ length: CONCURRENCY }, worker))
    } finally { setBusy(false) }
  }

  const downloadZip = async () => {
    const zip = new JSZip()
    for (const j of jobsRef.current) for (const o of j.outs) zip.file(`${j.name}/${o.name}`, o.blob)
    const b = await zip.generateAsync({ type: 'blob' })
    const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = 'logos_corriges.zip'; a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 5000)
  }

  /* ---------------- rendu ---------------- */
  const box: React.CSSProperties = { background: '#fff', borderRadius: 12, padding: 16, marginBottom: 16, border: '1px solid rgba(13,74,92,0.1)' }
  const btn = (bg: string): React.CSSProperties => ({ background: bg, color: '#fff', border: 'none', borderRadius: 8, padding: '8px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' })
  const small: React.CSSProperties = { padding: '4px 8px', borderRadius: 6, border: '1px solid #D1D5DB', fontSize: 12, cursor: 'pointer', background: '#fff' }
  const COLORS: Record<Job['status'], [string, string]> = { attente: ['#F3F4F6', '#374151'], 'en cours': ['#E8F2F5', '#0D4A5C'], ok: ['#DCFCE7', '#166534'], erreur: ['#FEE2E2', '#991B1B'] }
  const count = (j: Job) => { const v = j.isVisual.filter(Boolean).length; return { v, l: j.files.length - v, s: j.isVisual.filter((x, i) => x && j.sel[i]).length } }
  const nbVisuals = jobs.reduce((s, j) => s + count(j).s, 0)
  const nbLogos = jobs.reduce((s, j) => { const c = count(j); return s + c.s * c.l }, 0)
  const toggle = (id: number, i: number) => patch(id, j => ({ isVisual: j.isVisual.map((x, k) => (k === i ? !x : x)), sel: j.sel.map((x, k) => (k === i ? !j.isVisual[i] : x)) }))
  const select = (id: number, i: number, v: boolean) => patch(id, j => ({ sel: j.sel.map((x, k) => (k === i ? v : x)) }))
  const selectJob = (id: number, v: boolean) => patch(id, j => ({ sel: j.isVisual.map(x => x && v) }))
  const selectAll = (v: boolean, onlyUndone = false) => { for (const j of jobsRef.current) patch(j.id, { sel: j.isVisual.map((x, i) => x && v && !(onlyUndone && j.outs.some(o => o.visual === j.files[i].name))) }) }
  const isDone = (j: Job, i: number) => j.outs.some(o => o.visual === j.files[i].name)
  const totalCost = jobs.reduce((s, j) => s + j.cost, 0)
  const done = jobs.filter(j => j.status === 'ok' || j.status === 'erreur').length
  const anyOut = jobs.some(j => j.outs.length)
  const unsaved = jobs.some(j => j.outs.some(o => !o.saved))

  return (
    <div>
      <p style={{ fontSize: 13, color: '#6B7280', margin: '0 0 16px' }}>
        Dépose le dossier qui contient <strong>des sous-dossiers</strong>. Dans chaque sous-dossier : <strong>un ou plusieurs visuels</strong>
        et les <strong>photos zoomées des vrais logos</strong> (les mêmes logos sont corrigés sur tous les visuels du dossier). Le tri visuel / logo est automatique
        (nom contenant « logo », sinon images de mêmes dimensions = visuels, sinon la plus grande) : <strong>clique sur une vignette pour changer son rôle</strong>.
        Seule la zone du logo est recollée, le reste de l&apos;image ne bouge pas. Chaque <code>…{OUT_SUFFIX}.jpg</code> est enregistré dans le sous-dossier
        (Chrome / Edge), sinon proposé en ZIP. <strong>Seuls les visuels cochés sont traités</strong> (case en haut à gauche de chaque visuel, ou case du dossier) ;
        un visuel corrigé se décoche tout seul (✓) : recoche-le pour le refaire. Compter ~0,14 $ par logo et par visuel.
      </p>

      <div style={box}>
        <div
          onDragOver={e => { e.preventDefault(); setOver(true) }} onDragLeave={() => setOver(false)} onDrop={onDrop}
          style={{ border: `2px dashed ${over ? '#0D4A5C' : '#9CC9D6'}`, background: over ? '#E8F2F5' : '#F9FAFB', borderRadius: 10, padding: 24, textAlign: 'center', color: '#0D4A5C' }}>
          <div style={{ fontSize: 15, fontWeight: 600 }}>📁 Dépose ici le dossier de dossiers</div>
          <div style={{ fontSize: 12, color: '#6B7280', margin: '6px 0 10px' }}>ex. « POUR JEREM » avec TEST 1, TEST 2…</div>
          {'showDirectoryPicker' in (typeof window !== 'undefined' ? window : {}) &&
            <button onClick={pick} style={small} disabled={busy}>ou choisir le dossier…</button>}
        </div>
        {error && <div style={{ fontSize: 13, color: '#991B1B', marginTop: 10 }}>⚠ {error}</div>}
        {jobs.length > 0 && (
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 12 }}>
            <span style={{ fontSize: 13, color: '#374151' }}>
              {jobs.length} dossier{jobs.length > 1 ? 's' : ''} · <strong>{nbVisuals} visuel{nbVisuals > 1 ? 's' : ''} coché{nbVisuals > 1 ? 's' : ''}</strong> · {nbLogos} correction{nbLogos > 1 ? 's' : ''} de logo · ≈ {(nbLogos * 0.14).toFixed(2)} $ estimé
              {roots.length ? ' · écriture dans les dossiers' : ' · résultats en ZIP'}
              {totalCost > 0 && <> · <strong>{totalCost.toFixed(3)} $ dépensés</strong></>}
            </span>
            <div style={{ flex: 1 }} />
            {busy && <span style={{ fontSize: 13, color: '#0D4A5C' }}>⏳ {done}/{jobs.length} terminés</span>}
            <button onClick={() => selectAll(true)} style={small} disabled={busy}>☑ Tout cocher</button>
            {jobs.some(j => j.outs.length) && <button onClick={() => selectAll(true, true)} style={small} disabled={busy}>☑ Non faits seulement</button>}
            <button onClick={() => selectAll(false)} style={small} disabled={busy}>☐ Tout décocher</button>
            <button onClick={() => run()} style={btn('#0D4A5C')} disabled={busy || !nbVisuals}>
              ▶ Traiter les {nbVisuals} visuel{nbVisuals > 1 ? 's' : ''} coché{nbVisuals > 1 ? 's' : ''}
            </button>
            {anyOut && <button onClick={downloadZip} style={btn(unsaved ? '#0D4A5C' : '#6B7280')} disabled={busy}>⬇ ZIP des résultats</button>}
          </div>
        )}
      </div>

      {jobs.map(j => (
        <div key={j.id} style={{ ...box, padding: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <input type="checkbox" disabled={busy} title="Cocher / décocher tous les visuels du dossier"
              checked={count(j).s > 0 && count(j).s === count(j).v}
              ref={el => { if (el) el.indeterminate = count(j).s > 0 && count(j).s < count(j).v }}
              onChange={e => selectJob(j.id, e.target.checked)} style={{ width: 16, height: 16, cursor: 'pointer' }} />
            <strong style={{ color: '#0D4A5C' }}>{j.name}</strong>
            <span style={{ background: COLORS[j.status][0], color: COLORS[j.status][1], borderRadius: 6, padding: '2px 8px', fontSize: 12, fontWeight: 600 }}>{j.status}</span>
            <span style={{ fontSize: 12, color: '#6B7280' }}>{count(j).v} visuel{count(j).v > 1 ? 's' : ''} · {count(j).l} logo{count(j).l > 1 ? 's' : ''}{j.cost ? ` · ${j.cost.toFixed(3)} $` : ''}</span>
            {j.step && <span style={{ fontSize: 12, color: '#0D4A5C' }}>{j.step}</span>}
            {j.outs.length > 0 && <span style={{ fontSize: 12, color: '#166534' }}>✓ {j.outs.length} fichier{j.outs.length > 1 ? 's' : ''} {j.outs.every(o => o.saved) ? 'enregistré(s) dans le dossier' : 'prêt(s) (ZIP)'}</span>}
            {j.error && <span style={{ fontSize: 12, color: j.status === 'ok' ? '#B45309' : '#991B1B' }}>⚠ {j.error}</span>}
            <div style={{ flex: 1 }} />
            {!busy && (j.status === 'ok' || j.status === 'erreur') && <button onClick={() => run([j.id])} style={small} title="Refaire tous les visuels de ce dossier">↻ Refaire le dossier</button>}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
            {j.files.map((f, i) => (
              <div key={i} style={{ position: 'relative' }}>
              {j.isVisual[i] && (
                <label title={isDone(j, i) ? 'Déjà corrigé : cocher pour le refaire' : 'Cocher pour le traiter'}
                  style={{ position: 'absolute', top: 3, left: 3, zIndex: 1, background: 'rgba(255,255,255,0.9)', borderRadius: 4, padding: '0 3px', display: 'flex', alignItems: 'center', gap: 2, fontSize: 10, cursor: 'pointer' }}>
                  <input type="checkbox" disabled={busy} checked={j.sel[i]} onChange={e => select(j.id, i, e.target.checked)} style={{ margin: 0 }} />
                  {isDone(j, i) && <span style={{ color: '#166534', fontWeight: 700 }}>✓</span>}
                </label>
              )}
              <button disabled={busy || j.status === 'en cours'} onClick={() => toggle(j.id, i)} title={`${f.name} · ${j.dims[i]}\nCliquer pour en faire ${j.isVisual[i] ? 'un logo' : 'un visuel'}`}
                style={{ padding: 0, border: `2px solid ${j.isVisual[i] ? '#0D4A5C' : '#F59E0B'}`, borderRadius: 8, background: '#fff', cursor: busy ? 'default' : 'pointer', overflow: 'hidden', width: 96 }}>
                <img src={j.thumbs[i]} alt="" style={{ width: 96, height: 72, objectFit: 'contain', background: '#F3F4F6', display: 'block' }} />
                <div style={{ fontSize: 10, fontWeight: 700, color: '#fff', background: j.isVisual[i] ? '#0D4A5C' : '#F59E0B', padding: '1px 0' }}>{j.isVisual[i] ? 'VISUEL' : 'LOGO'}</div>
                <div style={{ fontSize: 9, color: '#6B7280', padding: '1px 2px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</div>
              </button>
              </div>
            ))}
          </div>
          {j.logos.length > 0 && (
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginTop: 10 }}>
              {j.logos.map(l => (
                <div key={`${l.visual}|${l.ref}`} style={{ fontSize: 11, color: '#6B7280' }}>
                  <div style={{ marginBottom: 4 }}>{count(j).v > 1 && <strong>{l.visual} · </strong>}{l.ref}{l.description ? ` — ${l.description}` : ''}</div>
                  {l.skipped && <div style={{ color: '#6B7280' }}>— logo absent de ce visuel, sauté</div>}
                  <div style={{ display: 'flex', gap: 4 }}>
                    {l.before && <img src={l.before} alt="avant" title="avant" style={{ borderRadius: 4, maxHeight: 180 }} />}
                    {l.after && <img src={l.after} alt="après" title="après" style={{ borderRadius: 4, maxHeight: 180, outline: '2px solid #22C55E' }} />}
                  </div>
                  {l.error && <div style={{ color: '#991B1B', marginTop: 4 }}>⚠ {l.error}</div>}
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}
