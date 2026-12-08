'use client'
/**
 * Onglet 👻 Ghost F&S — mode BATCH.
 * On dépose un dossier de dossiers (ex. TEE SHIRT, SWEAT…). Dans chaque sous-dossier : UN gabarit (« GAB » dans le nom,
 * modifiable d'un clic) = le packshot dont on copie la vue / le cadrage / le fond, et les photos des produits à passer en packshot.
 * Chaque résultat est écrit dans le sous-dossier : <photo>_ghost.jpg (puis _ghost_2, _3… : jamais d'écrasement),
 * sinon proposé en ZIP. Les fichiers …_ghost déjà présents sont ignorés à la lecture.
 */
import { useRef, useState } from 'react'
import JSZip from 'jszip'
import { compressImage } from '@/lib/compressImage'
import { foldersFromDrop, freeName, pickFolders, requestWrite, writeFile, type Folder } from '@/lib/readFolders'

const GHOST_RE = /_ghost(_\d+)?$/i
const stem = (n: string) => n.replace(/\.[^.]+$/, '')
const isGab = (n: string) => /gab/i.test(stem(n))
const RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9']
/** Ratio Gemini le plus proche des dimensions du gabarit. */
const nearestRatio = (w: number, h: number) =>
  RATIOS.reduce((b, r) => { const [a, c] = r.split(':').map(Number); const [x, y] = b.split(':').map(Number); return Math.abs(Math.log(a / c / (w / h))) < Math.abs(Math.log(x / y / (w / h))) ? r : b })
const PRICE: Record<string, number> = { '1K': 0.134, '2K': 0.134, '4K': 0.24 }
const sanitize = (s: string) => s.replace(/[\/\\:*?"<>|]/g, '_').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 80) || 'ghost'

type St = 'attente' | 'en cours' | 'ok' | 'erreur'
type Out = { idx: number; name: string; blob: Blob; url: string; saved: boolean }
type Job = {
  id: number; name: string; dir?: FileSystemDirectoryHandle; files: File[]; thumbs: string[]; dims: { w: number; h: number }[]
  gab: number; sel: boolean[]; st: St[]; errs: (string | undefined)[]; outs: Out[]; ignored: number
}

export default function GhostBatch({ prompt, ratio, quality, concurrency }: { prompt?: string; ratio: string; quality: string; concurrency: number }) {
  const [jobs, setJobs] = useState<Job[]>([])
  const [roots, setRoots] = useState<FileSystemDirectoryHandle[]>([])
  const [busy, setBusy] = useState(false)
  const [over, setOver] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [cost, setCost] = useState(0)
  const jobsRef = useRef<Job[]>([])
  const patch = (id: number, p: (j: Job) => Partial<Job>) => {
    jobsRef.current = jobsRef.current.map(j => (j.id === id ? { ...j, ...p(j) } : j))
    setJobs(jobsRef.current)
  }
  const setAt = <T,>(arr: T[], i: number, v: T) => arr.map((x, k) => (k === i ? v : x))

  const setFolders = async (list: Folder[], hs: FileSystemDirectoryHandle[]) => {
    for (const j of jobsRef.current) { j.thumbs.forEach(u => URL.revokeObjectURL(u)); j.outs.forEach(o => URL.revokeObjectURL(o.url)) }
    const js: Job[] = [], skipped: string[] = []
    const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name, 'fr', { numeric: true }))
    for (const f of sorted) {
      const files = f.files.filter(x => !GHOST_RE.test(stem(x.name))).sort((a, b) => a.name.localeCompare(b.name, 'fr', { numeric: true }))
      if (files.length < 2) { skipped.push(f.name); continue }
      const dims = await Promise.all(files.map(async x => { const b = await createImageBitmap(x); const d = { w: b.width, h: b.height }; b.close(); return d }))
      const gab = files.findIndex(x => isGab(x.name))
      js.push({ id: js.length, name: f.name, dir: f.dir, files, dims, gab, thumbs: files.map(x => URL.createObjectURL(x)),
        sel: files.map((_, i) => i !== gab && gab >= 0), st: files.map(() => 'attente'), errs: files.map(() => undefined),
        outs: [], ignored: f.files.length - files.length })
    }
    jobsRef.current = js; setJobs(js); setRoots(hs)
    setError(!js.length ? 'Aucun dossier exploitable : il faut dans chaque dossier le gabarit + au moins une photo à traiter.'
      : skipped.length ? `Ignoré (moins de 2 images) : ${skipped.join(', ')}` : null)
  }

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault(); setOver(false)
    if (busy) return
    const p = foldersFromDrop(e)
    try {
      const { folders, roots } = await p
      if (!folders.length) { setError('Dépose un dossier (pas des fichiers isolés).'); return }
      await setFolders(folders, roots)
    } catch (err: any) { setError(`Lecture du dossier : ${err?.message ?? err}`) }
  }
  const pick = async () => {
    try { const { folders, roots } = await pickFolders(); await setFolders(folders, roots) }
    catch (err: any) { if (err?.name !== 'AbortError') setError(`Lecture du dossier : ${err?.message ?? err}`) }
  }

  /** Le gabarit devient `i` ; l'ancien gabarit redevient une photo (décochée). */
  const setGab = (id: number, i: number) => patch(id, j => ({ gab: i, sel: j.sel.map((x, k) => (k === i ? false : k === j.gab ? false : j.gab < 0 ? true : x)) }))
  const select = (id: number, i: number, v: boolean) => patch(id, j => ({ sel: setAt(j.sel, i, v) }))
  const selectJob = (id: number, v: boolean) => patch(id, j => ({ sel: j.files.map((_, i) => v && i !== j.gab && j.gab >= 0) }))
  const isDone = (j: Job, i: number) => j.outs.some(o => o.idx === i)
  const selectAll = (v: boolean, onlyUndone = false) => {
    for (const j of jobsRef.current) patch(j.id, () => ({ sel: j.files.map((_, i) => v && i !== j.gab && j.gab >= 0 && !(onlyUndone && isDone(j, i))) }))
  }

  /* ---------------- traitement ---------------- */
  const run = async () => {
    setBusy(true); setError(null)
    try {
      const writable = await requestWrite(roots)
      if (roots.length && !writable) setError('Écriture dans le dossier refusée : les résultats seront à télécharger (ZIP).')
      const queue = jobsRef.current.flatMap(j => j.gab < 0 ? [] : j.files.map((_, i) => ({ id: j.id, i })).filter(({ i }) => j.sel[i] && i !== j.gab))
      const gabCache = new Map<number, Promise<File>>()
      const taken = new Map<number, Set<string>>()
      const one = async ({ id, i }: { id: number; i: number }) => {
        const j = jobsRef.current.find(x => x.id === id)!
        patch(id, x => ({ st: setAt(x.st, i, 'en cours'), errs: setAt(x.errs, i, undefined) }))
        try {
          let g = gabCache.get(id)
          if (!g) { const gf = j.files[j.gab]; g = compressImage(gf, { maxSide: 2048, quality: 0.9 }).catch(() => gf); gabCache.set(id, g) }
          const src = await compressImage(j.files[i], { maxSide: 2048, quality: 0.9 }).catch(() => j.files[i])
          const fd = new FormData()
          if (prompt) fd.set('prompt', prompt)
          fd.set('ratio', ratio === 'auto' ? nearestRatio(j.dims[j.gab].w, j.dims[j.gab].h) : ratio)
          fd.set('quality', quality)
          fd.append('reference', await g)
          fd.append('source', src)
          const resp = await fetch('/api/studio/ghost-fs', { method: 'POST', body: fd })
          const c = Number(resp.headers.get('x-image-cost') ?? 0); if (c > 0) setCost(v => v + c)
          const text = await resp.text()
          let json: any
          try { json = JSON.parse(text) } catch { throw new Error(`HTTP ${resp.status} : ${text.replace(/<[^>]+>/g, ' ').trim().slice(0, 160)}`) }
          if (!resp.ok) throw new Error(json.error || `HTTP ${resp.status}`)
          const url = json.imageUrl ?? json.url
          if (!url) throw new Error('Réponse sans image.')
          const blob = await fetch(url).then(r => r.blob())
          const ext = /png/.test(blob.type) ? 'png' : /webp/.test(blob.type) ? 'webp' : 'jpg'
          const t = taken.get(id) ?? new Set<string>(); taken.set(id, t)
          const name = await freeName(writable ? j.dir : undefined, `${sanitize(stem(j.files[i].name))}_ghost`, ext, t)
          t.add(name)
          let saved = false
          if (writable && j.dir) { try { await writeFile(j.dir, name, blob); saved = true } catch { /* repli ZIP */ } }
          patch(id, x => ({ st: setAt(x.st, i, 'ok'), sel: setAt(x.sel, i, false),
            outs: [...x.outs, { idx: i, name, blob, url: URL.createObjectURL(blob), saved }] }))
        } catch (e: any) {
          patch(id, x => ({ st: setAt(x.st, i, 'erreur'), errs: setAt(x.errs, i, e?.message ?? String(e)) }))
        }
      }
      const worker = async () => { for (let q = queue.shift(); q; q = queue.shift()) await one(q) }
      await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, 6)) }, worker))
    } finally { setBusy(false) }
  }

  const downloadZip = async () => {
    const zip = new JSZip()
    for (const j of jobsRef.current) for (const o of j.outs) zip.file(`${j.name}/${o.name}`, o.blob)
    const b = await zip.generateAsync({ type: 'blob', compression: 'STORE' })
    const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = 'ghost_batch.zip'; a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 5000)
  }

  /* ---------------- rendu ---------------- */
  const box: React.CSSProperties = { background: '#fff', borderRadius: 12, padding: 16, border: '1px solid #E5E7EB' }
  const btn = (bg: string): React.CSSProperties => ({ background: bg, color: '#fff', border: 'none', borderRadius: 8, padding: '8px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' })
  const small: React.CSSProperties = { padding: '4px 8px', borderRadius: 6, border: '1px solid #D1D5DB', fontSize: 12, cursor: 'pointer', background: '#fff' }
  const COLORS: Record<St, string> = { attente: '#9CA3AF', 'en cours': '#F59E0B', ok: '#10B981', erreur: '#EF4444' }
  const nbSel = jobs.reduce((s, j) => s + (j.gab < 0 ? 0 : j.sel.filter((x, i) => x && i !== j.gab).length), 0)
  const noGab = jobs.filter(j => j.gab < 0)
  const anyOut = jobs.some(j => j.outs.length)
  const unsaved = jobs.some(j => j.outs.some(o => !o.saved))
  const running = jobs.reduce((s, j) => s + j.st.filter(x => x === 'en cours').length, 0)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={box}>
        <p style={{ fontSize: 13, color: '#6B7280', margin: '0 0 12px' }}>
          Dépose le dossier qui contient <strong>des sous-dossiers</strong> (ex. TEE SHIRT, SWEAT…). Dans chaque sous-dossier : <strong>le gabarit</strong>
          (fichier avec « GAB » dans le nom = la vue, le cadrage et le fond à copier) et <strong>les photos des produits</strong> à passer en packshot.
          Si le gabarit est mal nommé, clique <strong>★</strong> sur la bonne image. Seules les photos <strong>cochées</strong> sont traitées ; une photo faite se décoche (✓), recoche-la pour la refaire.
          Chaque résultat est enregistré dans le sous-dossier : <code>photo_ghost.jpg</code>, puis <code>_ghost_2</code>… (jamais d&apos;écrasement), sinon en ZIP.
          Les paramètres (ratio, qualité, prompt) sont ceux du bloc ci-dessous ; ratio « auto » = celui du gabarit.
        </p>
        <div onDragOver={e => { e.preventDefault(); setOver(true) }} onDragLeave={() => setOver(false)} onDrop={onDrop}
          style={{ border: `2px dashed ${over ? '#0D4A5C' : '#9CC9D6'}`, background: over ? '#E8F2F5' : '#F9FAFB', borderRadius: 10, padding: 24, textAlign: 'center', color: '#0D4A5C' }}>
          <div style={{ fontSize: 15, fontWeight: 600 }}>📁 Dépose ici le dossier de dossiers</div>
          <div style={{ fontSize: 12, color: '#6B7280', margin: '6px 0 10px' }}>ex. un dossier avec TEE SHIRT, SWEAT, PANTALON…</div>
          {'showDirectoryPicker' in (typeof window !== 'undefined' ? window : {}) && <button onClick={pick} style={small} disabled={busy}>ou choisir le dossier…</button>}
        </div>
        {error && <div style={{ fontSize: 13, color: '#991B1B', marginTop: 10 }}>⚠ {error}</div>}
        {noGab.length > 0 && <div style={{ fontSize: 13, color: '#B45309', marginTop: 10 }}>★ Pas de gabarit trouvé dans : {noGab.map(j => j.name).join(', ')} — clique ★ sur le gabarit.</div>}
        {jobs.length > 0 && (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 12 }}>
            <span style={{ fontSize: 13, color: '#374151' }}>
              {jobs.length} dossier{jobs.length > 1 ? 's' : ''} · <strong>{nbSel} photo{nbSel > 1 ? 's' : ''} cochée{nbSel > 1 ? 's' : ''}</strong> · ≈ {(nbSel * (PRICE[quality] ?? 0.134)).toFixed(2)} $ estimé ({quality})
              {roots.length ? ' · écriture dans les dossiers' : ' · résultats en ZIP'}
              {cost > 0 && <> · <strong>{cost.toFixed(3)} $ dépensés</strong></>}
              {busy && <> · ⏳ {running} en cours</>}
            </span>
            <div style={{ flex: 1 }} />
            <button onClick={() => selectAll(true)} style={small} disabled={busy}>☑ Tout cocher</button>
            {anyOut && <button onClick={() => selectAll(true, true)} style={small} disabled={busy}>☑ Non faits seulement</button>}
            <button onClick={() => selectAll(false)} style={small} disabled={busy}>☐ Tout décocher</button>
            <button onClick={run} style={btn(busy || !nbSel ? '#9CA3AF' : '#0D4A5C')} disabled={busy || !nbSel}>
              {busy ? '⏳ Génération…' : `👻 Traiter les ${nbSel} photo${nbSel > 1 ? 's' : ''} cochée${nbSel > 1 ? 's' : ''}`}
            </button>
            {anyOut && <button onClick={downloadZip} style={btn(unsaved ? '#10B981' : '#6B7280')} disabled={busy}>📦 ZIP des résultats</button>}
          </div>
        )}
      </div>

      {jobs.map(j => {
        const todo = j.files.map((_, i) => i).filter(i => i !== j.gab)
        const ns = j.gab < 0 ? 0 : todo.filter(i => j.sel[i]).length
        return (
          <div key={j.id} style={{ ...box, padding: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
              <input type="checkbox" disabled={busy || j.gab < 0} title="Cocher / décocher toutes les photos du dossier"
                checked={ns > 0 && ns === todo.length} ref={el => { if (el) el.indeterminate = ns > 0 && ns < todo.length }}
                onChange={e => selectJob(j.id, e.target.checked)} style={{ width: 16, height: 16, cursor: 'pointer' }} />
              <strong style={{ color: '#0D4A5C' }}>{j.name}</strong>
              <span style={{ fontSize: 12, color: j.gab < 0 ? '#B45309' : '#6B7280' }}>
                {j.gab < 0 ? '★ gabarit à choisir' : `gabarit : ${j.files[j.gab].name}`} · {todo.length} photo{todo.length > 1 ? 's' : ''}
                {j.ignored ? ` · ${j.ignored} résultat(s) _ghost existant(s) ignoré(s)` : ''}
              </span>
              {j.outs.length > 0 && <span style={{ fontSize: 12, color: '#166534' }}>✓ {j.outs.length} fichier{j.outs.length > 1 ? 's' : ''} {j.outs.every(o => o.saved) ? 'enregistré(s) dans le dossier' : 'prêt(s) (ZIP)'}</span>}
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              {j.files.map((f, i) => {
                const gab = i === j.gab, outs = j.outs.filter(o => o.idx === i), last = outs[outs.length - 1]
                return (
                  <div key={i} style={{ width: 120, border: `2px solid ${gab ? '#7C3AED' : '#E5E7EB'}`, borderRadius: 8, overflow: 'hidden', background: '#fff', position: 'relative' }}>
                    {!gab && j.gab >= 0 && (
                      <label title={isDone(j, i) ? 'Déjà fait : cocher pour le refaire' : 'Cocher pour le traiter'}
                        style={{ position: 'absolute', top: 3, left: 3, zIndex: 1, background: 'rgba(255,255,255,0.9)', borderRadius: 4, padding: '0 3px', display: 'flex', alignItems: 'center', gap: 2, fontSize: 10, cursor: 'pointer' }}>
                        <input type="checkbox" disabled={busy} checked={j.sel[i]} onChange={e => select(j.id, i, e.target.checked)} style={{ margin: 0 }} />
                        {isDone(j, i) && <span style={{ color: '#166534', fontWeight: 700 }}>✓</span>}
                      </label>
                    )}
                    {!gab && (
                      <button onClick={() => setGab(j.id, i)} disabled={busy} title="Définir comme gabarit (GAB)"
                        style={{ position: 'absolute', top: 3, right: 3, zIndex: 1, border: 'none', borderRadius: 4, background: 'rgba(255,255,255,0.9)', fontSize: 12, cursor: busy ? 'default' : 'pointer', padding: '0 4px', color: '#7C3AED' }}>★</button>
                    )}
                    <div style={{ display: 'flex' }}>
                      <img src={j.thumbs[i]} alt="" style={{ width: last ? 60 : 120, height: 120, objectFit: 'contain', background: '#F3F4F6', display: 'block' }} />
                      {last && <a href={last.url} target="_blank" rel="noreferrer" title={last.name}><img src={last.url} alt="" style={{ width: 60, height: 120, objectFit: 'contain', background: '#fff', display: 'block', outline: '2px solid #10B981', outlineOffset: -2 }} /></a>}
                    </div>
                    <div style={{ fontSize: 10, fontWeight: 700, color: '#fff', background: gab ? '#7C3AED' : COLORS[j.st[i]], padding: '1px 4px', textAlign: 'center' }}>
                      {gab ? '★ GABARIT' : j.st[i] === 'ok' ? `✓ ${outs.length > 1 ? `${outs.length} versions` : 'fait'}` : j.st[i].toUpperCase()}
                    </div>
                    <div style={{ fontSize: 9, color: '#6B7280', padding: '1px 3px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={f.name}>{f.name}</div>
                    {j.errs[i] && <div style={{ fontSize: 9, color: '#EF4444', padding: '0 3px 2px' }} title={j.errs[i]}>{j.errs[i]!.slice(0, 70)}</div>}
                  </div>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}
