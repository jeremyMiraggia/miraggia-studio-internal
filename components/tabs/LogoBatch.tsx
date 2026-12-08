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
import { foldersFromDrop, pickFolders, type Folder } from '@/lib/readFolders'
import { canvasOf, fixLogo, loadBitmap, logoUrl, toBlob } from '@/lib/logoGemini'
import JSZip from 'jszip'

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

  const setFolders = async (list: Folder[], hs: FileSystemDirectoryHandle[]) => {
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
    const p = foldersFromDrop(e)
    try {
      const { folders: acc, roots: hs } = await p
      if (!acc.length) { setError('Dépose un dossier (pas des fichiers isolés).'); return }
      await setFolders(acc, hs)
    } catch (err: any) { setError(`Lecture du dossier : ${err?.message ?? err}`) }
  }

  const pick = async () => {
    try {
      const { folders, roots } = await pickFolders()
      await setFolders(folders, roots)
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
        if (!p) { p = logoUrl(f); refUrls.set(f, p) }
        return p
      }
      let failures = 0

      for (const [vi, visualFile] of visuals.entries()) {
        const vtag = visuals.length > 1 ? `visuel ${vi + 1}/${visuals.length} · ` : ''
        const vb = await loadBitmap(visualFile)
        const main = canvasOf(vb.width, vb.height)
        main.getContext('2d')!.drawImage(vb, 0, 0); vb.close()
        let fixed = 0

        for (const [k, ref] of refs.entries()) {
          const log: LogoLog = { visual: visualFile.name, ref: ref.name }
          const pushLog = () => patch(job.id, j => ({ logos: [...j.logos.filter(l => !(l.visual === log.visual && l.ref === log.ref)), { ...log }] }))
          const tag = `${vtag}logo ${k + 1}/${refs.length} (${ref.name})`
          try {
            const rUrl = await refUrl(ref)
            const r = await fixLogo(main, rUrl, {
              onStep: st => patch(job.id, { step: `${tag} : ${st}` }),
              onBefore: x => { Object.assign(log, x); pushLog() },
              addCost: c => patch(job.id, j => ({ cost: j.cost + c })),
            })
            Object.assign(log, r); pushLog()
            if (r.skipped) continue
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
