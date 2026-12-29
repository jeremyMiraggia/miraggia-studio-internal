'use client'
/**
 * Retouches Photoshop, batch — un dossier « bonne qualité » + un dossier « bon produit ». Les paires sont retrouvées
 * d'après l'image (lib/fusionPairs.ts), les noms peuvent être différents. Une paire douteuse attend une validation.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import JSZip from 'jszip'
import { filesFromDrop, isImage } from '@/lib/dropImages'
import { Cancelled, DEFAULT_FADE, DEFAULT_SENS, FusionWorker, encode, fuse, saveBlob, type Format } from '@/lib/fusionClient'
import { SMALL, signature, type Pair, type Signature } from '@/lib/fusionPairs'
import RetoucheUnit from './RetoucheUnit'

type Src = { file: File; path: string; thumb: string; sig: Signature }
type Row = { good: number; product: number | null; ok: boolean; status: 'todo' | 'running' | 'done' | 'error'; thumb?: string; blob?: Blob; saved?: boolean; byHand?: boolean; empty?: boolean; error?: string }
type Input = { file: File; path: string }

/** Visuels traités en même temps. */
const PARALLEL = 2

const makeThumb = (src: CanvasImageSource, w: number, h: number, side: number) => {
  const k = side / Math.max(w, h), c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k))
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height)
  ctx.imageSmoothingQuality = 'high'; ctx.drawImage(src, 0, 0, c.width, c.height)
  return c
}
async function readSource({ file, path }: Input): Promise<Src> {
  const bm = await createImageBitmap(file, { imageOrientation: 'from-image' })
  const big = makeThumb(bm, bm.width, bm.height, 320), ratio = bm.width / bm.height
  bm.close()
  const s = makeThumb(big, big.width, big.height, SMALL), img = s.getContext('2d')!.getImageData(0, 0, s.width, s.height)
  return { file, path, thumb: big.toDataURL('image/jpeg', 0.85), sig: signature({ data: img.data, width: img.width, height: img.height }, ratio, path) }
}
/** « Dossier/sous/visuel.jpg » → « sous/visuel » : on garde les sous-dossiers, pas le dossier déposé. */
const inner = (path: string) => (path.includes('/') ? path.slice(path.indexOf('/') + 1) : path).replace(/\.[^./]+$/, '')

export default function RetoucheBatch() {
  const [goodIn, setGoodIn] = useState<Input[]>([])
  const [productIn, setProductIn] = useState<Input[]>([])
  const [goods, setGoods] = useState<Src[]>([])
  const [products, setProducts] = useState<Src[]>([])
  const [rows, setRowsState] = useState<Row[]>([])
  const rowsRef = useRef<Row[]>([])
  const [step, setStep] = useState('')
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [unread, setUnread] = useState<string[]>([])
  const [sens, setSens] = useState(DEFAULT_SENS)
  const [fade, setFade] = useState(DEFAULT_FADE)
  const [format, setFormat] = useState<Format>('png')
  const [editing, setEditing] = useState<number | null>(null)
  const [outName, setOutName] = useState<string | null>(null)
  const outDir = useRef<any>(null)
  const pool = useRef<FusionWorker[]>([])
  const cache = useRef(new Map<File, Src>())
  const busy = !!step || running

  const setRows = (r: Row[]) => { rowsRef.current = r; setRowsState(r) }
  const patch = (i: number, p: Partial<Row>) => setRows(rowsRef.current.map((r, k) => (k === i ? { ...r, ...p } : r)))
  const stopPool = () => { pool.current.forEach(w => w.stop()); pool.current = [] }
  useEffect(() => stopPool, [])

  /* ----------- lecture des dossiers + association ----------- */
  useEffect(() => {
    if (!goodIn.length || !productIn.length) { setGoods([]); setProducts([]); setRows([]); return }
    let alive = true
    const w = new FusionWorker()
    ;(async () => {
      setError(null); setRows([]); setUnread([])
      const total = goodIn.length + productIn.length, bad: string[] = []
      let n = 0
      const read = async (list: Input[]) => {
        const out: Src[] = []
        for (const x of list) {
          if (!alive) return out
          setStep(`Lecture des visuels ${++n}/${total}…`)
          try { const s = cache.current.get(x.file) ?? (await readSource(x)); cache.current.set(x.file, s); out.push(s) } catch { bad.push(x.path) }
        }
        return out
      }
      const g = await read(goodIn), p = await read(productIn)
      if (!alive) return
      setUnread(bad)
      setStep('Association des visuels…')
      const pairs = await w.ask<Pair[]>({ type: 'pair', good: g.map(s => s.sig), product: p.map(s => s.sig) }, [], k => { if (alive) setStep(`Association des visuels ${k}/${g.length}…`) })
      if (!alive) return
      setGoods(g); setProducts(p)
      setRows(pairs.map(x => ({ good: x.good, product: x.product, ok: x.sure, status: 'todo' as const })))
      setStep('')
    })().catch(e => { if (alive && !(e instanceof Cancelled)) { setStep(''); setError(e?.message ?? String(e)) } }).finally(() => w.stop())
    return () => { alive = false; w.stop(); setStep('') }
  }, [goodIn, productIn])

  const load = (set: (i: Input[]) => void) => (list: Input[]) => {
    const imgs = list.filter(x => isImage(x.file)).sort((a, b) => a.path.localeCompare(b.path, 'fr', { numeric: true }))
    if (list.length && !imgs.length) { setError('Aucune image JPG, PNG ou WEBP dans ce dossier.'); return }
    if (rowsRef.current.some(r => r.status === 'done') && !window.confirm('Changer de dossier efface les visuels déjà créés dans cette page. Continuer ?')) return
    set(imgs)
  }

  /** Changer de bon produit : s'il servait ailleurs, les deux lignes échangent. */
  const choose = (i: number, product: number | null) => {
    const old = rowsRef.current[i].product, reset = { status: 'todo' as const, thumb: undefined, blob: undefined, saved: false, byHand: false, error: undefined, empty: false }
    setRows(rowsRef.current.map((r, k) => k === i ? { ...r, ...reset, product, ok: product !== null }
      : product !== null && r.product === product ? { ...r, ...reset, product: old, ok: false } : r))
  }

  /* ----------- traitement ----------- */
  /** Chemins de sortie uniques, même si « a.jpg » et « a.png » sont dans le dossier. */
  const names = useMemo(() => {
    const used = new Set<string>()
    return goods.map(g => { let n = `${inner(g.path)}_final`; for (let k = 2; used.has(n.toLowerCase()); k++) n = `${inner(g.path)}_final_${k}`; used.add(n.toLowerCase()); return n })
  }, [goods])

  const store = async (i: number, canvas: HTMLCanvasElement, empty: boolean, byHand = false) => {
    const blob = await encode(canvas, format), thumb = makeThumb(canvas, canvas.width, canvas.height, 320).toDataURL('image/jpeg', 0.85)
    let saved = false
    if (outDir.current) {
      const parts = `${names[rowsRef.current[i].good]}.${format}`.split('/')
      let dir = outDir.current
      for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true })
      const out = await (await dir.getFileHandle(parts[parts.length - 1], { create: true })).createWritable()
      await out.write(blob); await out.close(); saved = true
    }
    // déjà sur le disque : on ne garde pas le fichier en mémoire
    patch(i, { status: 'done', thumb, blob: saved ? undefined : blob, saved, byHand, empty, error: undefined })
  }

  const ready = rows.flatMap((r, i) => (r.ok && r.product !== null && r.status !== 'done' ? [i] : []))
  const doneCount = rows.filter(r => r.status === 'done').length
  const zipCount = rows.filter(r => r.blob).length
  const doubt = rows.filter(r => r.product !== null && !r.ok).length
  const alone = rows.filter(r => r.product === null).length
  const unused = products.map((_, p) => p).filter(p => !rows.some(r => r.product === p))

  const run = async () => {
    if (busy || !ready.length) return
    const queue = [...ready]
    setRunning(true); setError(null)
    pool.current = Array.from({ length: Math.min(PARALLEL, queue.length) }, () => new FusionWorker())
    await Promise.all(pool.current.map(async w => {
      for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
        const r = rowsRef.current[i]
        patch(i, { status: 'running', error: undefined })
        try {
          const { canvas, empty } = await fuse(w, goods[r.good].file, products[r.product!].file, sens, fade)
          await store(i, canvas, empty)
          canvas.width = canvas.height = 0
        } catch (e: any) {
          if (e instanceof Cancelled) { patch(i, { status: 'todo' }); queue.length = 0; return }
          patch(i, { status: 'error', error: e?.message ?? String(e) })
        }
      }
    }))
    stopPool(); setRunning(false)
  }

  const pickOut = async () => {
    try { const h = await (window as any).showDirectoryPicker({ mode: 'readwrite' }); outDir.current = h; setOutName(h.name) }
    catch (e: any) { if (e?.name !== 'AbortError') setError('Ce navigateur ne permet pas de choisir un dossier de sortie : utilise le ZIP.') }
  }
  const zip = async () => {
    setStep('Préparation du ZIP…')
    try {
      const z = new JSZip()
      rows.forEach(r => { if (r.blob) z.file(`${names[r.good]}.${r.blob.type === 'image/png' ? 'png' : 'jpg'}`, r.blob) })
      saveBlob(await z.generateAsync({ type: 'blob', compression: 'STORE' }), 'retouches_photoshop.zip')
    } catch (e: any) { setError(`ZIP : ${e?.message ?? e}`) }
    finally { setStep('') }
  }

  /* ----------- rendu ----------- */
  const card: React.CSSProperties = { background: '#fff', borderRadius: 12, padding: 16, marginBottom: 16, border: '1px solid rgba(13,74,92,0.1)' }
  const pill = (on: boolean, enabled = true): React.CSSProperties => ({ padding: '6px 10px', borderRadius: 6, border: '1px solid #D1D5DB', fontSize: 12, fontWeight: 600, cursor: enabled ? 'pointer' : 'not-allowed', opacity: enabled ? 1 : 0.5, background: on ? '#0D4A5C' : '#fff', color: on ? '#fff' : '#374151' })
  const lab: React.CSSProperties = { fontSize: 12, color: '#374151', display: 'flex', alignItems: 'center', gap: 6 }
  const img: React.CSSProperties = { width: '100%', height: 170, objectFit: 'contain', background: '#F3F4F6', borderRadius: 6, display: 'block' }
  const hole = (t: string) => <div style={{ ...img, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: '#9CA3AF' }}>{t}</div>
  // À vérifier d'abord, puis sans paire, puis le reste
  const rank = (r: Row) => (r.product === null ? 1 : r.ok ? 2 : 0)
  const order = rows.map((_, i) => i).sort((a, b) => rank(rows[a]) - rank(rows[b]) || a - b)
  const edit = editing !== null ? rows[editing] : null

  return (
    <div>
      {edit && edit.product !== null && (
        <RetoucheUnit key={editing} job={{
          good: goods[edit.good].file, product: products[edit.product].file, sens, fade, format,
          onSave: async c => { await store(editing!, c, false, true); setEditing(null) }, onClose: () => setEditing(null),
        }} />
      )}
      <div style={{ display: edit ? 'none' : 'block' }}>
        <div style={{ ...card, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <FolderDrop label="1 — Dossier bonne qualité" hint="Les visuels initiaux, avant repasse" count={goodIn.length} disabled={running} onFiles={load(setGoodIn)} />
          <FolderDrop label="2 — Dossier bon produit" hint="Les mêmes visuels, avec le produit corrigé" count={productIn.length} disabled={running} onFiles={load(setProductIn)} />
          <div style={{ gridColumn: '1 / -1', fontSize: 12, color: '#6B7280' }}>Les noms peuvent être différents : les paires sont retrouvées d&apos;après l&apos;image.</div>
        </div>

        {(step || error) && <div role="status" style={{ ...card, fontSize: 13, color: error ? '#991B1B' : '#0D4A5C' }}>{error ? `⚠ ${error}` : `⏳ ${step}`}</div>}

        {rows.length > 0 && (
          <>
            <div style={card}>
              <div style={{ fontSize: 13, color: '#0D4A5C', marginBottom: 10 }}>
                <strong>{rows.filter(r => r.ok).length} paire{rows.filter(r => r.ok).length > 1 ? 's' : ''} prête{rows.filter(r => r.ok).length > 1 ? 's' : ''}</strong> sur {rows.length} visuel{rows.length > 1 ? 's' : ''}
                {doubt > 0 && <span style={{ color: '#92400E' }}> · {doubt} à vérifier</span>}
                {alone > 0 && <span style={{ color: '#991B1B' }}> · {alone} sans bon produit</span>}
                {doneCount > 0 && <span style={{ color: '#047857' }}> · {doneCount} créé{doneCount > 1 ? 's' : ''}</span>}
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                <button onClick={run} disabled={busy || !ready.length} style={{ ...pill(true, !busy && !!ready.length), padding: '8px 14px', fontSize: 13 }}>{running ? `⏳ ${doneCount}/${doneCount + ready.length}…` : `▶ Créer ${ready.length} visuel${ready.length > 1 ? 's' : ''}`}</button>
                {running && <button onClick={stopPool} style={pill(false)}>■ Arrêter</button>}
                <button onClick={zip} disabled={busy || !zipCount} style={{ ...pill(false, !busy && !!zipCount), padding: '8px 14px', fontSize: 13 }}>⬇ ZIP ({zipCount})</button>
                <button onClick={pickOut} disabled={busy} style={pill(!!outName, !busy)} title="Chaque visuel est enregistré dans ce dossier dès qu'il est prêt">📂 {outName ? `Sortie : ${outName}` : 'Dossier de sortie (optionnel)'}</button>
                {outName && <button onClick={() => { outDir.current = null; setOutName(null) }} disabled={busy} style={pill(false, !busy)} aria-label="Retirer le dossier de sortie">✕</button>}
                <select value={format} onChange={e => setFormat(e.target.value as Format)} disabled={busy} aria-label="Format" style={pill(false, !busy)}>
                  <option value="png">PNG (sans perte)</option><option value="jpg">JPG</option>
                </select>
                <label style={{ ...lab, marginLeft: 'auto' }}>Fondu <input type="range" min={0} max={150} step={5} value={fade} disabled={busy} onChange={e => setFade(+e.target.value)} /> {fade}</label>
                <label style={lab}>Sensibilité <input type="range" min={0} max={100} step={5} value={sens} disabled={busy} onChange={e => setSens(+e.target.value)} /> {sens}</label>
              </div>
              {rows.some(r => r.status === 'done' && !r.byHand) && !busy && <button onClick={() => setRows(rowsRef.current.map(r => (r.status === 'done' && !r.byHand ? { ...r, status: 'todo', thumb: undefined, blob: undefined, saved: false } : r)))} style={{ ...pill(false), marginTop: 10 }}>↻ Tout refaire avec ces réglages{rows.some(r => r.byHand) ? ' (sauf retouches à la main)' : ''}</button>}
              {unread.length > 0 && <div style={{ fontSize: 12, color: '#991B1B', marginTop: 8 }}>⚠ Illisibles, ignorés : {unread.join(', ')}</div>}
              {unused.length > 0 && <div style={{ fontSize: 12, color: '#92400E', marginTop: 8 }}>Bons produits non utilisés : {unused.map(p => products[p].path.split('/').pop()).join(', ')}</div>}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(420px, 1fr))', gap: 12 }}>
              {order.map(i => {
                const r = rows[i], g = goods[r.good], p = r.product === null ? null : products[r.product]
                const lock = busy, tone = r.status === 'error' || !p ? '#EF4444' : !r.ok ? '#F59E0B' : r.status === 'done' ? '#10B981' : 'rgba(13,74,92,0.15)'
                return (
                  <div key={i} style={{ background: '#fff', border: `2px solid ${tone}`, borderRadius: 10, padding: 10, minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={g.path}>{g.path.split('/').pop()}</div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6, fontSize: 11, color: '#6B7280' }}>
                      <div>Bonne qualité<img src={g.thumb} alt="Bonne qualité" style={img} /></div>
                      <div>Bon produit{p ? <img src={p.thumb} alt="Bon produit" style={img} /> : hole('aucun')}</div>
                      <div>Final{r.thumb ? <img src={r.thumb} alt="Visuel final" style={img} /> : hole(r.status === 'running' ? '⏳' : '—')}</div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, marginTop: 8, alignItems: 'center' }}>
                      <select value={r.product ?? ''} disabled={lock} aria-label={`Bon produit de ${g.path}`} onChange={e => choose(i, e.target.value === '' ? null : +e.target.value)} style={{ ...pill(false, !lock), flex: 1, minWidth: 0, fontWeight: 400 }}>
                        <option value="">Aucun</option>
                        {products.map((x, k) => <option key={k} value={k}>{x.path.split('/').pop()}</option>)}
                      </select>
                      {p && !r.ok && <button onClick={() => patch(i, { ok: true })} disabled={lock} style={pill(true, !lock)}>✓ C&apos;est bon</button>}
                      {p && r.ok && <button onClick={() => setEditing(i)} disabled={lock} style={pill(false, !lock)}>🖌 Retoucher</button>}
                    </div>
                    {p && !r.ok && <div style={{ fontSize: 12, color: '#92400E', marginTop: 6 }}>Paire à vérifier : valide-la ou choisis le bon visuel.</div>}
                    {r.empty && <div style={{ fontSize: 12, color: '#92400E', marginTop: 6 }}>⚠ Aucun changement net trouvé : ouvre « Retoucher » pour peindre la zone.</div>}
                    {r.saved && <div style={{ fontSize: 12, color: '#047857', marginTop: 6 }}>✓ Enregistré dans le dossier de sortie</div>}
                    {r.error && <div style={{ fontSize: 12, color: '#991B1B', marginTop: 6 }}>⚠ {r.error}</div>}
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function FolderDrop({ label, hint, count, disabled, onFiles }: { label: string; hint: string; count: number; disabled: boolean; onFiles: (f: Input[]) => void }) {
  const [hover, setHover] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  return (
    <div role="button" tabIndex={0} aria-label={label}
      onClick={() => { if (!disabled) input.current?.click() }} onKeyDown={e => { if (e.key === 'Enter' && !disabled) input.current?.click() }}
      onDragOver={e => { e.preventDefault(); setHover(true) }} onDragLeave={() => setHover(false)}
      onDrop={async e => { e.preventDefault(); setHover(false); if (!disabled) onFiles(await filesFromDrop(e.dataTransfer)) }}
      style={{ border: `1.5px dashed ${hover ? '#0D4A5C' : 'rgba(13,74,92,0.25)'}`, background: hover ? '#E8F2F5' : '#FAFBFC', borderRadius: 10, padding: 16, textAlign: 'center', cursor: disabled ? 'not-allowed' : 'pointer' }}>
      <div style={{ fontSize: 22, marginBottom: 6 }}>📁</div>
      <div style={{ fontSize: 13, color: '#0D4A5C', fontWeight: 600 }}>{label}</div>
      <div style={{ fontSize: 11, color: '#6B7A8A', marginTop: 2 }}>{hint} · glisse le dossier ou clique</div>
      {count > 0 && <div style={{ fontSize: 12, color: '#047857', fontWeight: 600, marginTop: 6 }}>✓ {count} visuel{count > 1 ? 's' : ''}</div>}
      <input ref={input} type="file" multiple style={{ display: 'none' }} {...({ webkitdirectory: '' } as object)} onClick={e => e.stopPropagation()}
        onChange={e => { const f = Array.from(e.target.files ?? []).map(file => ({ file, path: (file as any).webkitRelativePath || file.name })); e.target.value = ''; if (f.length) onFiles(f) }} />
    </div>
  )
}
