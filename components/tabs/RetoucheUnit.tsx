'use client'
/**
 * Retouches Photoshop, un visuel — l'image bonne qualité + l'image bon produit (repassée par l'IA) → le visuel final :
 * tout vient de la bonne qualité, sauf la zone du produit qui a changé. Détection automatique, retouchable au pinceau.
 * Tout se passe dans le navigateur (lib/fusion.ts), sans IA ni crédit.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import Dropzone from '@/components/ui/Dropzone'
import { Cancelled, DEFAULT_FADE, DEFAULT_SENS, FusionWorker, drawFinal, encode, pixels, readImage, saveBlob, thresholdOf, type Format } from '@/lib/fusionClient'
import type { Patch } from '@/lib/fusion'

type View = 'final' | 'a' | 'b'
type Tool = 'none' | 'add' | 'erase'
type Doc = { a: ImageData; b: ImageData; w: number; h: number }
/** Ouvert depuis le batch : images imposées, et le résultat retourne dans le lot. */
type Job = { good: File; product: File; sens: number; fade: number; format: Format; onSave: (canvas: HTMLCanvasElement) => Promise<void>; onClose: () => void }

export default function RetoucheUnit({ job }: { job?: Job }) {
  const startSens = job?.sens ?? DEFAULT_SENS
  const [good, setGood] = useState<File[]>(job ? [job.good] : [])
  const [product, setProduct] = useState<File[]>(job ? [job.product] : [])
  const [doc, setDoc] = useState<Doc | null>(null)
  const [step, setStep] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [empty, setEmpty] = useState(false)
  const [sens, setSens] = useState(startSens)
  const [fade, setFade] = useState(job?.fade ?? DEFAULT_FADE)
  const [view, setView] = useState<View>('final')
  const [showZone, setShowZone] = useState(false)
  const [tool, setTool] = useState<Tool>('none')
  const [size, setSize] = useState(40)
  const [zoom, setZoom] = useState(0)          // 0 = ajusté à l'écran
  const [format, setFormat] = useState<Format>(job?.format ?? 'png')
  const [undoCount, setUndoCount] = useState(0)

  const [worker] = useState(() => new FusionWorker())
  const auto = useRef<Uint8Array>(new Uint8Array(0))     // zone détectée
  const manual = useRef<Int8Array>(new Int8Array(0))     // pinceau : 1 = ajouté, -1 = retiré, 0 = auto
  const undo = useRef<Int8Array[]>([])
  const finalRef = useRef<HTMLCanvasElement | null>(null) // visuel final, en pleine définition
  const baseRef = useRef<HTMLCanvasElement>(null)
  const zoneRef = useRef<HTMLCanvasElement>(null)
  const stroke = useRef<{ x: number; y: number } | null>(null)
  const latest = useRef(0)

  useEffect(() => () => worker.stop(), [worker])

  /* ----------- affichage ----------- */
  const paintBase = useCallback((d: Doc, v: View) => {
    const c = baseRef.current; if (!c) return
    if (c.width !== d.a.width || c.height !== d.a.height) { c.width = d.a.width; c.height = d.a.height }
    const ctx = c.getContext('2d')!
    if (v === 'final' && finalRef.current) ctx.drawImage(finalRef.current, 0, 0)
    else ctx.putImageData(v === 'b' ? d.b : d.a, 0, 0)
  }, [])

  const currentMask = () => Uint8Array.from(auto.current, (v, i) => (manual.current[i] ? (manual.current[i] > 0 ? 1 : 0) : v))

  const paintZone = useCallback((d: Doc) => {
    const c = zoneRef.current; if (!c) return
    if (c.width !== d.w || c.height !== d.h) { c.width = d.w; c.height = d.h }
    const img = new ImageData(d.w, d.h), m = currentMask()
    for (let i = 0; i < m.length; i++) if (m[i]) { img.data[i * 4] = 244; img.data[i * 4 + 1] = 63; img.data[i * 4 + 2] = 94; img.data[i * 4 + 3] = 120 }
    c.getContext('2d')!.putImageData(img, 0, 0)
  }, [])

  useEffect(() => { if (doc) paintBase(doc, view) }, [doc, view, paintBase])
  useEffect(() => { if (doc) paintZone(doc) }, [doc, paintZone])

  /* ----------- calcul ----------- */
  const recompose = async (d: Doc, v: View, f = fade) => {
    const run = ++latest.current, mask = currentMask()
    setEmpty(!mask.some(x => x))
    paintZone(d)
    const patch = await worker.ask<Patch | null>({ type: 'compose', mask, fade: f }, [mask.buffer])
    if (run !== latest.current) return       // un coup de pinceau plus récent est en cours de calcul
    const c = finalRef.current ?? (finalRef.current = document.createElement('canvas'))
    drawFinal(c, d.a, patch)
    paintBase(d, v)
  }
  const guard = async (f: () => Promise<void>) => {
    try { await f(); setStep('') }
    catch (e: any) { if (!(e instanceof Cancelled)) { setStep(''); setError(e?.message ?? String(e)) } }
  }

  // Les deux images sont là → tout part tout seul
  useEffect(() => {
    let alive = true
    worker.stop(); latest.current++
    setDoc(null); setError(null); setEmpty(false); setSens(startSens); setView('final'); setTool('none'); setShowZone(false); setZoom(0); setUndoCount(0); setStep('')
    undo.current = []; finalRef.current = null
    if (!good[0] || !product[0]) return
    setStep('Lecture des images…')
    guard(async () => {
      const [a, b] = await Promise.all([readImage(good[0]), readImage(product[0])])
      if (!alive) throw new Cancelled()
      setStep('Superposition des deux images…')
      const r = await worker.ask<{ w: number; h: number; warped: Uint8ClampedArray<ArrayBuffer> }>({
        type: 'load', a: pixels(a), b: pixels(b),
      })
      setStep('Recherche de ce qui a changé sur le produit…')
      auto.current = await worker.ask<Uint8Array>({ type: 'detect', threshold: thresholdOf(startSens) })
      manual.current = new Int8Array(r.w * r.h)
      const d: Doc = { a, b: new ImageData(r.warped, a.width, a.height), w: r.w, h: r.h }
      await recompose(d, 'final')
      setDoc(d)
    })
    return () => { alive = false }
  }, [good, product]) // eslint-disable-line react-hooks/exhaustive-deps

  const redetect = () => {
    if (!doc || step) return
    setStep('Nouvelle détection…'); setError(null)
    guard(async () => { auto.current = await worker.ask<Uint8Array>({ type: 'detect', threshold: thresholdOf(sens) }); await recompose(doc, view) })
  }

  /* ----------- pinceau ----------- */
  const painting = tool !== 'none' && !step
  const at = (e: React.PointerEvent) => {
    const r = zoneRef.current!.getBoundingClientRect()
    return { x: ((e.clientX - r.left) / r.width) * doc!.w, y: ((e.clientY - r.top) / r.height) * doc!.h }
  }
  const dab = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    const { w, h } = doc!, r = Math.max(1, (size / 2) * (Math.max(w, h) / 2000)), val = tool === 'add' ? 1 : -1
    const n = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / (r / 3)))
    for (let k = 0; k <= n; k++) {
      const cx = from.x + ((to.x - from.x) * k) / n, cy = from.y + ((to.y - from.y) * k) / n
      for (let y = Math.max(0, Math.ceil(cy - r)); y <= Math.min(h - 1, cy + r); y++) for (let x = Math.max(0, Math.ceil(cx - r)); x <= Math.min(w - 1, cx + r); x++)
        if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) manual.current[y * w + x] = val
    }
    const ctx = zoneRef.current!.getContext('2d')!
    ctx.save(); ctx.lineCap = 'round'; ctx.lineWidth = 2 * r
    ctx.strokeStyle = tool === 'add' ? 'rgb(244,63,94)' : 'rgb(37,99,235)'
    ctx.beginPath(); ctx.moveTo(from.x, from.y); ctx.lineTo(to.x + 0.01, to.y); ctx.stroke(); ctx.restore()
  }
  const [stroking, setStroking] = useState(false)
  const onDown = (e: React.PointerEvent) => {
    if (!painting || !doc || e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    undo.current = [...undo.current.slice(-14), manual.current.slice()]; setUndoCount(undo.current.length)
    const p = at(e); stroke.current = p; setStroking(true); dab(p, p)
  }
  const onMove = (e: React.PointerEvent) => { if (stroke.current) { const p = at(e); dab(stroke.current, p); stroke.current = p } }
  const onUp = () => { if (!stroke.current) return; stroke.current = null; setStroking(false); setError(null); guard(() => recompose(doc!, view)) }
  const undoLast = () => {
    const prev = undo.current.pop(); setUndoCount(undo.current.length)
    if (prev && doc) { manual.current = prev; guard(() => recompose(doc, view)) }
  }

  /* ----------- export ----------- */
  const download = async () => {
    const c = finalRef.current; if (!c || step) return
    setStep(job ? 'Enregistrement dans le lot…' : 'Préparation du fichier…')
    await guard(async () => {
      if (job) await job.onSave(c)
      else saveBlob(await encode(c, format), `${good[0].name.replace(/\.[^.]+$/, '')}_final.${format}`)
    })
  }

  /* ----------- rendu ----------- */
  const card: React.CSSProperties = { background: '#fff', borderRadius: 12, padding: 16, marginBottom: 16, border: '1px solid rgba(13,74,92,0.1)' }
  const pill = (on: boolean): React.CSSProperties => ({ padding: '6px 10px', borderRadius: 6, border: '1px solid #D1D5DB', fontSize: 12, fontWeight: 600, cursor: 'pointer', background: on ? '#0D4A5C' : '#fff', color: on ? '#fff' : '#374151' })
  const row: React.CSSProperties = { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }
  const lab: React.CSSProperties = { fontSize: 12, color: '#374151', display: 'flex', alignItems: 'center', gap: 6 }
  const accept = 'image/jpeg,image/png,image/webp'

  return (
    <div>
      {job ? (
        <div style={{ ...row, fontSize: 13, color: '#0D4A5C' }}>
          <button onClick={job.onClose} style={pill(false)}>← Retour au lot</button>
          <strong>{job.good.name}</strong>
        </div>
      ) : (
        <div style={{ ...card, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <Dropzone files={good} onChange={setGood} accept={accept} label="1 — Image bonne qualité" hint="Le visuel initial, avant repasse" minHeight={90} />
          <Dropzone files={product} onChange={setProduct} accept={accept} label="2 — Image bon produit" hint="Le même visuel, avec le produit corrigé" minHeight={90} />
        </div>
      )}

      {(step || error) && <div role="status" style={{ ...card, fontSize: 13, color: error ? '#991B1B' : '#0D4A5C' }}>{error ? `⚠ ${error}` : `⏳ ${step}`}</div>}

      {doc && (
        <div style={card}>
          <div style={row}>
            {([['final', 'Visuel final'], ['a', 'Bonne qualité'], ['b', 'Bon produit']] as [View, string][]).map(([v, t]) => <button key={v} onClick={() => setView(v)} style={pill(view === v)}>{t}</button>)}
            <label style={lab}><input type="checkbox" checked={showZone} onChange={e => setShowZone(e.target.checked)} /> voir la zone recollée</label>
            <select value={zoom} onChange={e => setZoom(+e.target.value)} aria-label="Zoom" style={pill(false)}>
              <option value={0}>Ajusté</option><option value={0.5}>50 %</option><option value={1}>100 %</option><option value={2}>200 %</option>
            </select>
            <div style={{ flex: 1 }} />
            {!job && <select value={format} onChange={e => setFormat(e.target.value as Format)} aria-label="Format" style={pill(false)}>
              <option value="png">PNG (sans perte)</option><option value="jpg">JPG</option>
            </select>}
            <button onClick={download} disabled={!!step} style={{ ...pill(true), padding: '8px 14px', fontSize: 13, opacity: step ? 0.5 : 1 }}>{job ? '✓ Enregistrer dans le lot' : '⬇ Télécharger'}</button>
          </div>

          <div style={{ ...row, background: '#FAFBFC', borderRadius: 8, padding: 8 }}>
            <span style={{ ...lab, fontWeight: 600 }}>Corriger la zone :</span>
            <button onClick={() => setTool(tool === 'add' ? 'none' : 'add')} style={pill(tool === 'add')} title="Peins ce qui doit venir de l'image bon produit">🖌 Prendre le bon produit</button>
            <button onClick={() => setTool(tool === 'erase' ? 'none' : 'erase')} style={pill(tool === 'erase')} title="Peins ce qui doit rester de l'image bonne qualité">🧽 Garder la bonne qualité</button>
            <label style={lab}>Taille <input type="range" min={6} max={200} value={size} onChange={e => setSize(+e.target.value)} /></label>
            <button onClick={undoLast} disabled={!undoCount || !!step} style={{ ...pill(false), opacity: undoCount && !step ? 1 : 0.5 }}>↩ Annuler</button>
            <label style={{ ...lab, marginLeft: 'auto' }} title="Largeur du passage progressif entre les deux images ; 0 = bord net">
              Fondu <input type="range" min={0} max={150} step={5} value={fade} disabled={!!step} onChange={e => { const f = +e.target.value; setFade(f); guard(() => recompose(doc, view, f)) }} /> {fade}
            </label>
            <label style={lab} title="Plus haut : détecte des changements plus subtils">
              Sensibilité <input type="range" min={0} max={100} step={5} value={sens} disabled={!!step} onChange={e => setSens(+e.target.value)} onPointerUp={redetect} onKeyUp={redetect} /> {sens}
            </label>
          </div>

          {empty && <div style={{ fontSize: 13, color: '#92400E', marginBottom: 10 }}>⚠ Aucun changement net trouvé : monte la sensibilité, ou peins la zone avec « Prendre le bon produit ».</div>}

          <div style={{ overflow: 'auto', maxHeight: '80vh', borderRadius: 6 }}>
            <div style={{ position: 'relative', width: zoom ? doc.a.width * zoom : `min(100%, calc(78vh * ${doc.a.width / doc.a.height}))` }}>
              <canvas ref={baseRef} style={{ width: '100%', display: 'block' }} />
              <canvas ref={zoneRef} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
                style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: stroking ? 0.5 : showZone ? 1 : 0, cursor: painting ? 'crosshair' : 'default', touchAction: painting ? 'none' : 'auto' }} />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
