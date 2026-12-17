'use client'
/**
 * Onglet 🎨 Couleur — balance des couleurs, vibrance et saturation sur un visuel ou un
 * dossier entier, dans le navigateur (canvas) : pas d'upload, pas de coût API.
 * Le réglage s'applique à tout le lot, ou à un seul visuel (« réglage propre »,
 * que l'application au lot ne remplace pas).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import JSZip from 'jszip'
import { applyColor, neutralize, sampleColor, NEUTRAL_COLOR, type Balance, type ColorParams, type Range } from '@/lib/color'
import { decodeFile, outputType, processFile } from '@/lib/grain'
import { filesFromDrop, isImage } from '@/lib/dropImages'

type Status = 'pending' | 'running' | 'done' | 'error'
type Item = { file: File; path: string; thumbUrl: string; status: Status; outBlob?: Blob; error?: string; applied?: string; solo?: boolean }
/** applied = réglages de la dernière application ; solo = réglage propre, à part du lot */

const bal = (cr: number, mg: number, yb: number): ColorParams => ({ ...NEUTRAL_COLOR, all: { cr, mg, yb } })
const PRESETS: { label: string; p: ColorParams }[] = [
  { label: 'Anti-rose léger', p: bal(-2, 5, -3) },
  { label: 'Anti-rose moyen', p: bal(-5, 12, -7) },
  { label: 'Anti-rose fort',  p: bal(-10, 24, -14) },
]
const RANGES: { id: Range; label: string }[] = [
  { id: 'all', label: 'Toute l’image' }, { id: 'shadows', label: 'Ombres' }, { id: 'mids', label: 'Tons moyens' }, { id: 'highs', label: 'Hautes lumières' },
]
const AXES: { k: keyof Balance; from: string; to: string; bg: string }[] = [
  { k: 'cr', from: 'Cyan',    to: 'Rouge', bg: 'linear-gradient(90deg, #22B8CF, #D1D5DB, #E03131)' },
  { k: 'mg', from: 'Magenta', to: 'Vert',  bg: 'linear-gradient(90deg, #D6409F, #D1D5DB, #2F9E44)' },
  { k: 'yb', from: 'Jaune',   to: 'Bleu',  bg: 'linear-gradient(90deg, #F2C200, #D1D5DB, #2B5FD9)' },
]
const clamp100 = (v: number) => Math.max(-100, Math.min(100, v || 0))

/** Aperçu ajusté : copie réduite, pour que les curseurs répondent vite sur les grandes photos. */
const PREVIEW_SIDE = 1600
function shrink(img: ImageData): ImageData {
  const k = PREVIEW_SIDE / Math.max(img.width, img.height)
  if (k >= 1) return img
  const full = document.createElement('canvas'); full.width = img.width; full.height = img.height
  full.getContext('2d')!.putImageData(img, 0, 0)
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k)
  const ctx = c.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'; ctx.drawImage(full, 0, 0, c.width, c.height)
  return ctx.getImageData(0, 0, c.width, c.height)
}

function outputPath(it: Item, suffix: boolean) {
  const type = outputType(it.file)
  const ext = type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg'
  const base = it.path.replace(/\.[a-z0-9]+$/i, '')
  const keepExt = it.path.match(/\.(jpe?g|png|webp)$/i)?.[1]
  return `${base}${suffix ? '_couleur' : ''}.${keepExt ?? ext}`
}

export default function ColorTab() {
  const [items, setItems]       = useState<Item[]>([])
  const itemsRef                = useRef<Item[]>([])
  const [params, setParams]     = useState<ColorParams>(NEUTRAL_COLOR)
  const paramsKey               = JSON.stringify(params)
  const [range, setRange]       = useState<Range>('all')
  const [pipette, setPipette]   = useState(false)
  const [suffix, setSuffix]     = useState(true)
  const [selected, setSelected] = useState(0)
  const [hover, setHover]       = useState(false)
  const [running, setRunning]   = useState(false)
  const [progress, setProgress] = useState('')
  const [zipping, setZipping]   = useState(false)
  const [error, setError]       = useState<string | null>(null)
  const [info, setInfo]         = useState<string | null>(null)
  const [outDirName, setOutDirName] = useState<string | null>(null)
  const outDirRef = useRef<any>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const dirInputRef  = useRef<HTMLInputElement>(null)

  // Aperçu
  const [split, setSplit]         = useState(50)
  const [zoom100, setZoom100]     = useState(false)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewErr, setPreviewErr]   = useState<string | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const origRef   = useRef<{ key: string; img: ImageData; small: ImageData } | null>(null)

  const commit = (next: Item[]) => { itemsRef.current = next; setItems(next) }
  const setItem = (idx: number, patch: Partial<Item>) => {
    const next = [...itemsRef.current]; next[idx] = { ...next[idx], ...patch }; commit(next)
  }

  /* ----------- Entrée ----------- */
  const addFiles = (incoming: { file: File; path: string }[]) => {
    const imgs = incoming.filter(x => isImage(x.file))
    const skipped = incoming.length - imgs.length
    const seen = new Set(itemsRef.current.map(i => `${i.path}:${i.file.size}`))
    const fresh = imgs.filter(x => !seen.has(`${x.path}:${x.file.size}`))
      .map(x => ({ file: x.file, path: x.path, thumbUrl: URL.createObjectURL(x.file), status: 'pending' as Status }))
    if (!fresh.length && !skipped) return
    commit([...itemsRef.current, ...fresh])
    setError(null)
    setInfo(`${fresh.length} visuel${fresh.length > 1 ? 's' : ''} ajouté${fresh.length > 1 ? 's' : ''}${skipped ? ` · ${skipped} fichier(s) ignoré(s) (pas des images)` : ''}`)
  }
  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault(); setHover(false)
    try { addFiles(await filesFromDrop(e.dataTransfer)) }
    catch (err: any) { setError(`Lecture du dépôt : ${err?.message ?? err}`) }
  }
  const onPick = (list: FileList | null) => {
    if (!list) return
    addFiles(Array.from(list).map(f => ({ file: f, path: (f as any).webkitRelativePath || f.name })))
  }
  const clearAll = () => {
    itemsRef.current.forEach(i => URL.revokeObjectURL(i.thumbUrl))
    commit([]); setSelected(0); origRef.current = null; setInfo(null); setError(null)
  }
  const removeAt = (idx: number) => {
    URL.revokeObjectURL(itemsRef.current[idx].thumbUrl)
    commit(itemsRef.current.filter((_, i) => i !== idx))
    setSelected(s => Math.max(0, Math.min(s > idx ? s - 1 : s, itemsRef.current.length - 1)))
  }

  const updateParams = (patch: Partial<ColorParams>) => { if (!running) setParams(p => ({ ...p, ...patch })) }
  const setAxis = (k: keyof Balance, v: number) => updateParams({ [range]: { ...params[range], [k]: clamp100(v) } })

  /** Sortie à jour : faite avec le réglage affiché, ou avec un réglage propre au visuel. */
  const isFresh = (it: Item) => it.status === 'done' && (!!it.solo || it.applied === paramsKey)

  /** Pipette : rend neutre (gris) la zone cliquée. Lit toujours la photo d'origine, pas l'aperçu corrigé. */
  const pickNeutral = (e: React.MouseEvent<HTMLElement>) => {
    const orig = origRef.current?.img
    if (!pipette || running || !orig) return
    const box = e.currentTarget.getBoundingClientRect()
    const k = Math.min(box.width / orig.width, box.height / orig.height)   // object-fit: contain
    const x = Math.floor((e.clientX - box.left - (box.width - orig.width * k) / 2) / k)
    const y = Math.floor((e.clientY - box.top - (box.height - orig.height * k) / 2) / k)
    if (x < 0 || y < 0 || x >= orig.width || y >= orig.height) return
    const all = neutralize(sampleColor(orig, x, y, Math.max(5, Math.round(orig.width / 300))))
    if (!all) return setError('Pipette : zone blanche, noire ou trop colorée. Clique sur un gris ou un mur clair qui devrait être neutre.')
    setError(null); setPipette(false); setRange('all')
    updateParams({ all, shadows: NEUTRAL_COLOR.shadows, mids: NEUTRAL_COLOR.mids, highs: NEUTRAL_COLOR.highs })
  }

  /* ----------- Aperçu (pleine résolution, débounce) ----------- */
  const current = items[selected]
  useEffect(() => {
    if (!current) return
    let cancelled = false
    const key = `${current.path}:${current.file.size}`
    const t = setTimeout(async () => {
      setPreviewBusy(true); setPreviewErr(null)
      try {
        if (origRef.current?.key !== key) {
          const img = await decodeFile(current.file)
          if (cancelled) return
          origRef.current = { key, img, small: shrink(img) }
        }
        if (cancelled) return
        const orig = zoom100 ? origRef.current!.img : origRef.current!.small
        const img = new ImageData(new Uint8ClampedArray(orig.data), orig.width, orig.height)
        applyColor(img, params)
        const c = canvasRef.current
        if (!c || cancelled) return
        c.width = img.width; c.height = img.height
        c.getContext('2d')!.putImageData(img, 0, 0)
      } catch (e: any) {
        if (!cancelled) setPreviewErr(`Aperçu impossible : ${e?.message ?? e}`)
      } finally {
        if (!cancelled) setPreviewBusy(false)
      }
    }, 60)
    return () => { cancelled = true; clearTimeout(t) }
  }, [current?.file, current?.path, params, zoom100]) // eslint-disable-line react-hooks/exhaustive-deps

  /* ----------- Sortie ----------- */
  const pickOutDir = async () => {
    try {
      // @ts-ignore
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' })
      outDirRef.current = handle; setOutDirName(handle.name ?? 'dossier')
    } catch (e: any) {
      if (e?.name !== 'AbortError') setError(`Sélection dossier : ${e?.message ?? e}`)
    }
  }
  const writeToDir = async (relPath: string, blob: Blob) => {
    let dir = outDirRef.current
    const parts = relPath.split('/')
    for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true })
    const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true })
    const w = await fh.createWritable(); await w.write(blob); await w.close()
  }

  const run = async (only?: number) => {
    if (running) return
    const todo = only !== undefined ? [only]
      : itemsRef.current.map((_, i) => i).filter(i => !itemsRef.current[i].solo && !isFresh(itemsRef.current[i]))
    if (!todo.length) return
    setRunning(true); setError(null)
    const p = params, done = { status: 'done' as Status, applied: paramsKey, solo: only !== undefined }
    for (let k = 0; k < todo.length; k++) {
      const idx = todo[k], it = itemsRef.current[idx]
      setProgress(`${k + 1}/${todo.length}`)
      setItem(idx, { status: 'running', error: undefined })
      await new Promise(r => setTimeout(r, 0))   // laisse l'UI respirer
      try {
        const { blob } = await processFile(it.file, img => applyColor(img, p))
        if (outDirRef.current) {
          await writeToDir(outputPath(it, suffix), blob)
          setItem(idx, { ...done, outBlob: undefined })          // déjà sur disque : on ne garde pas le blob en mémoire
        } else {
          setItem(idx, { ...done, outBlob: blob })
        }
      } catch (e: any) {
        setItem(idx, { status: 'error', outBlob: undefined, error: e?.message ?? String(e) })
      }
    }
    setProgress(''); setRunning(false)
  }

  const downloadZip = async () => {
    const done = itemsRef.current.filter(i => i.outBlob && isFresh(i))
    if (!done.length) return
    const save = (blob: Blob, name: string) => {
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a'); a.href = url; a.download = name; a.click()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
    }
    if (done.length === 1) return save(done[0].outBlob!, outputPath(done[0], suffix).split('/').pop()!)
    setZipping(true)
    try {
      const zip = new JSZip()
      for (const it of done) zip.file(outputPath(it, suffix), it.outBlob!)
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' })
      save(blob, `couleur_${Date.now()}.zip`)
    } catch (e: any) { setError(`ZIP : ${e?.message ?? e}`) }
    finally { setZipping(false) }
  }

  const stats = useMemo(() => ({
    total: items.length,
    done: items.filter(isFresh).length,
    inMemory: items.filter(i => i.outBlob && isFresh(i)).length,
    errors: items.filter(i => i.status === 'error').length,
    toRun: items.filter(i => !i.solo && !isFresh(i)).length,
  }), [items, paramsKey]) // eslint-disable-line react-hooks/exhaustive-deps

  /* ----------- Styles ----------- */
  const card: React.CSSProperties = { border: '1px solid #E5E7EB', borderRadius: 12, padding: 16, background: '#fff', boxShadow: '0 1px 2px rgba(0,0,0,0.04)' }
  const label: React.CSSProperties = { fontSize: 12, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 600, marginBottom: 6 }
  const btn = (bg: string, color = '#fff'): React.CSSProperties => ({ background: bg, color, border: 'none', borderRadius: 8, padding: '8px 16px', fontWeight: 600, fontSize: 14, cursor: 'pointer' })
  const small = (active = false): React.CSSProperties => ({ ...btn(active ? '#0D4A5C' : '#E5E7EB', active ? '#fff' : '#374151'), padding: '4px 10px', fontSize: 12 })
  const rowStyle: React.CSSProperties = { fontSize: 12, color: '#374151', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }
  const setParamsIfIdle = (p: ColorParams) => { if (!running) setParams(p) }
  const num = (value: number, onChange: (v: number) => void, name: string) => (
    <input type="number" min={-100} max={100} step={0.5} value={value} aria-label={`${name} (valeur)`} onChange={e => onChange(+e.target.value)}
           style={{ width: 56, fontSize: 12, fontWeight: 700, textAlign: 'center', border: '1px solid #D1D5DB', borderRadius: 4 }} />
  )
  const pill = (bg: string): React.CSSProperties => ({ background: bg, color: '#fff', borderRadius: 999, padding: '1px 6px', fontSize: 9, fontWeight: 600 })

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={card}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
          <span style={{ fontSize: 22 }}>🎨</span>
          <h2 style={{ margin: 0, color: '#0D4A5C', fontSize: 18 }}>Couleur — balance des couleurs et vibrance</h2>
        </div>
        <p style={{ fontSize: 13, color: '#6B7280', margin: 0 }}>
          Dépose un visuel, plusieurs ou un dossier entier, règle les couleurs sur l'aperçu, puis applique à tout le lot ou à un seul visuel.
          Photo trop rose : utilise la pipette, ou pousse le curseur Magenta / Vert vers le vert.
          Tout se passe dans le navigateur (aucun envoi, pleine résolution, format d'origine conservé).
        </p>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(280px, 1fr) minmax(0, 2fr)', gap: 16, alignItems: 'start' }}>
        {/* ---- Colonne gauche : entrée + réglages ---- */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={card}>
            <div style={label}>1 — Visuels</div>
            <div
              onDrop={onDrop}
              onDragOver={e => { e.preventDefault(); setHover(true) }}
              onDragLeave={e => { e.preventDefault(); setHover(false) }}
              style={{
                border: `1.5px dashed ${hover ? '#0D4A5C' : 'rgba(13,74,92,0.25)'}`, background: hover ? '#E8F2F5' : '#FAFBFC',
                borderRadius: 10, padding: 16, textAlign: 'center', transition: 'all 0.15s ease',
              }}
            >
              <div style={{ fontSize: 22, marginBottom: 6 }}>⬆</div>
              <div style={{ fontSize: 13, color: '#0D4A5C', fontWeight: 600 }}>Glisse des visuels ou un dossier</div>
              <div style={{ fontSize: 11, color: '#6B7A8A', margin: '2px 0 10px' }}>JPG, PNG, WebP — sous-dossiers conservés</div>
              <div style={{ display: 'flex', gap: 6, justifyContent: 'center' }}>
                <button onClick={() => fileInputRef.current?.click()} style={small()}>📄 Fichiers</button>
                <button onClick={() => dirInputRef.current?.click()} style={small()}>📁 Dossier</button>
              </div>
              <input ref={fileInputRef} type="file" multiple accept="image/*" style={{ display: 'none' }}
                     onChange={e => { onPick(e.target.files); e.target.value = '' }} />
              <input ref={dirInputRef} type="file" multiple style={{ display: 'none' }}
                     // @ts-ignore — attribut non standard, supporté par Chrome/Edge/Firefox
                     webkitdirectory=""
                     onChange={e => { onPick(e.target.files); e.target.value = '' }} />
            </div>
            {info && <div style={{ fontSize: 11, color: '#6B7280', marginTop: 6 }}>{info}</div>}
            {items.length > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8, fontSize: 12, color: '#374151' }}>
                <span>{items.length} visuel{items.length > 1 ? 's' : ''}</span>
                <button onClick={clearAll} disabled={running} style={small()}>Vider</button>
              </div>
            )}
          </div>

          <div style={card}>
            <div style={label}>2 — Réglages</div>
            <button onClick={() => setPipette(v => !v)} disabled={!current || running} style={{ ...small(pipette), width: '100%', padding: '8px 10px', opacity: current ? 1 : 0.5 }}>
              💧 {pipette ? 'Clique sur la photo une zone qui devrait être grise ou blanc cassé' : 'Pipette : choisir une zone neutre (mur, sol gris…)'}
            </button>
            <div style={{ display: 'flex', gap: 6, margin: '10px 0 14px', flexWrap: 'wrap' }}>
              {PRESETS.map(pr => (
                <button key={pr.label} onClick={() => setParamsIfIdle(pr.p)} style={small(paramsKey === JSON.stringify(pr.p))}>{pr.label}</button>
              ))}
              <button onClick={() => setParamsIfIdle(NEUTRAL_COLOR)} style={small()}>↺ Remettre à zéro</button>
            </div>

            <div style={{ fontSize: 12, fontWeight: 700, color: '#374151', marginBottom: 6 }}>Balance des couleurs</div>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 8 }}>
              {RANGES.map(x => (
                <button key={x.id} onClick={() => setRange(x.id)} style={small(range === x.id)}>
                  {x.label}{Object.values(params[x.id]).some(Boolean) ? ' •' : ''}
                </button>
              ))}
            </div>
            {AXES.map(a => (
              <div key={a.k} style={{ marginBottom: 8 }}>
                <div style={rowStyle}><span>{a.from}</span>{num(params[range][a.k], v => setAxis(a.k, v), `${a.from} / ${a.to}`)}<span>{a.to}</span></div>
                <input type="range" min={-100} max={100} step={1} value={params[range][a.k]} aria-label={`${a.from} / ${a.to}`} title="Double-clic : remettre à 0"
                       onChange={e => setAxis(a.k, +e.target.value)} onDoubleClick={() => setAxis(a.k, 0)} style={{ width: '100%' }} />
                <div style={{ height: 4, borderRadius: 2, background: a.bg }} />
              </div>
            ))}

            {([['vibrance', 'Vibrance', 'Ravive surtout les couleurs ternes, ménage les peaux'], ['saturation', 'Saturation', 'Toutes les couleurs ; -100 = noir et blanc']] as const).map(([k, name, help]) => (
              <div key={k} style={{ marginTop: 12 }}>
                <div style={rowStyle}><b>{name}</b>{num(params[k], v => updateParams({ [k]: clamp100(v) }), name)}</div>
                <input type="range" min={-100} max={100} step={1} value={params[k]} aria-label={name} title="Double-clic : remettre à 0"
                       onChange={e => updateParams({ [k]: +e.target.value })} onDoubleClick={() => updateParams({ [k]: 0 })} style={{ width: '100%' }} />
                <div style={{ fontSize: 10, color: '#9CA3AF' }}>{help}</div>
              </div>
            ))}

            <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, color: '#374151', marginTop: 12 }}>
              <input type="checkbox" checked={suffix} onChange={e => setSuffix(e.target.checked)} />
              Ajouter <code>_couleur</code> au nom des fichiers
            </label>
          </div>

          <div style={card}>
            <div style={label}>3 — Appliquer</div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
              <button onClick={pickOutDir} disabled={running} style={small(!!outDirName)}>📂 {outDirName ? `Sortie : ${outDirName}` : 'Dossier de sortie (optionnel)'}</button>
              {outDirName && <button onClick={() => { outDirRef.current = null; setOutDirName(null) }} disabled={running} style={small()}>✕</button>}
            </div>
            <div style={{ fontSize: 11, color: '#6B7280', marginBottom: 10 }}>
              {outDirName ? 'Chaque visuel est écrit dans ce dossier dès qu\'il est prêt.' : 'Sans dossier de sortie, les visuels sont gardés en mémoire pour le téléchargement.'}
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button onClick={() => run()} disabled={running || stats.toRun === 0}
                      style={{ ...btn(running || stats.toRun === 0 ? '#9CA3AF' : '#0D4A5C'), cursor: running || stats.toRun === 0 ? 'not-allowed' : 'pointer' }}>
                {running ? `⏳ ${progress}…` : `🎨 Appliquer à ${stats.toRun} visuel${stats.toRun > 1 ? 's' : ''}`}
              </button>
              {items.length > 1 && current && (
                <button onClick={() => run(selected)} disabled={running} style={btn('#6B7A8A')}
                        title="Le visuel affiché garde ce réglage : « Appliquer » au lot ne le remplacera pas">Seulement à celui affiché</button>
              )}
              <button onClick={downloadZip} disabled={zipping || stats.inMemory === 0}
                      style={{ ...btn(stats.inMemory === 0 ? '#9CA3AF' : '#374151'), cursor: stats.inMemory === 0 ? 'not-allowed' : 'pointer' }}>
                {zipping ? '⏳ ZIP…' : stats.inMemory === 1 ? '⬇ Télécharger' : `⬇ ZIP (${stats.inMemory})`}
              </button>
            </div>
            {stats.done > 0 && <div style={{ fontSize: 12, color: '#047857', marginTop: 8 }}>✓ {stats.done}/{stats.total} traité{stats.done > 1 ? 's' : ''}</div>}
            {stats.errors > 0 && <div style={{ fontSize: 12, color: '#B91C1C', marginTop: 4 }}>✕ {stats.errors} erreur(s) — relance « Appliquer » pour réessayer</div>}
            {error && <div style={{ marginTop: 10, background: '#FEF2F2', color: '#991B1B', padding: 8, borderRadius: 6, fontSize: 12 }}>❌ {error}</div>}
          </div>
        </div>

        {/* ---- Colonne droite : aperçu ---- */}
        <div style={{ ...card, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
            <div style={{ ...label, marginBottom: 0 }}>Aperçu {current ? `— ${current.path}` : ''} {previewBusy && '⏳'}</div>
            {current && (
              <div style={{ display: 'flex', gap: 6 }}>
                <button onClick={() => setZoom100(false)} style={small(!zoom100)}>Ajusté</button>
                <button onClick={() => setZoom100(true)} style={small(zoom100)}>100 %</button>
              </div>
            )}
          </div>

          {!current ? (
            <div style={{ aspectRatio: '4/3', border: '1px dashed #E5E7EB', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#9CA3AF', fontSize: 13 }}>
              Dépose des visuels pour voir l'aperçu
            </div>
          ) : (
            <>
              <div style={{ overflow: zoom100 ? 'auto' : 'hidden', maxHeight: zoom100 ? '70vh' : undefined, borderRadius: 8, background: '#F3F4F6' }}>
                <div onClick={pickNeutral} style={{ position: 'relative', width: zoom100 ? 'max-content' : '100%', lineHeight: 0, cursor: pipette ? 'crosshair' : undefined }}>
                  {/* Avant (gauche) = original ; après (droite) = canvas corrigé, découpé */}
                  <img src={current.thumbUrl} alt="avant"
                       style={zoom100 ? { display: 'block', maxWidth: 'none' } : { display: 'block', width: '100%', maxHeight: '70vh', objectFit: 'contain' }} />
                  <canvas ref={canvasRef}
                          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', clipPath: `inset(0 0 0 ${split}%)` }} />
                  <div style={{ position: 'absolute', top: 0, bottom: 0, left: `${split}%`, width: 2, background: '#fff', boxShadow: '0 0 4px rgba(0,0,0,0.5)', pointerEvents: 'none' }} />
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 11, color: '#6B7280' }}>
                <span>Avant</span>
                <input type="range" min={0} max={100} value={split} onChange={e => setSplit(+e.target.value)} style={{ flex: 1 }} />
                <span>Après</span>
              </div>
              {current.solo && (
                <div style={{ fontSize: 12, color: '#374151', marginTop: 6 }}>
                  ★ Ce visuel a son propre réglage, à part du lot.{' '}
                  <button onClick={() => setItem(selected, { solo: false })} disabled={running} style={small()}>Remettre dans le lot</button>
                </div>
              )}
              {previewErr && <div style={{ fontSize: 12, color: '#B91C1C', marginTop: 6 }}>{previewErr}</div>}
            </>
          )}

          {items.length > 0 && (
            <>
              <div style={{ ...label, marginTop: 16 }}>Visuels — clique pour prévisualiser</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(84px, 1fr))', gap: 6, maxHeight: 320, overflowY: 'auto' }}>
                {items.map((it, idx) => (
                  <div key={`${it.path}:${idx}`} onClick={() => setSelected(idx)} title={it.error ?? it.path}
                       style={{ position: 'relative', borderRadius: 6, overflow: 'hidden', cursor: 'pointer', aspectRatio: '1/1',
                                border: idx === selected ? '2px solid #0D4A5C' : '1px solid rgba(13,74,92,0.1)' }}>
                    <img src={it.thumbUrl} alt={it.path} loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                    <div style={{ position: 'absolute', top: 3, left: 3 }}>
                      {it.status === 'running' && <span style={pill('#F59E0B')}>⏳</span>}
                      {isFresh(it)              && <span style={pill('#10B981')}>{it.solo ? '★' : '✓'}</span>}
                      {it.status === 'error'   && <span style={pill('#EF4444')}>✕</span>}
                    </div>
                    {!running && (
                      <button onClick={e => { e.stopPropagation(); removeAt(idx) }} title="Retirer"
                              style={{ position: 'absolute', top: 3, right: 3, width: 18, height: 18, borderRadius: '50%', border: 'none',
                                       background: 'rgba(13,74,92,0.85)', color: '#fff', fontSize: 13, lineHeight: 1, cursor: 'pointer', padding: 0 }}>×</button>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
