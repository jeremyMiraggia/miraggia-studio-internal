'use client'
/**
 * Onglet 🏷 Logo — mode Unitaire : même moteur que le BATCH (Gemini localise + redessine, seule la zone du logo est recollée),
 * pour UN visuel et un ou plusieurs logos. On peut dessiner sur l'aperçu la position de chaque logo (une ou plusieurs zones
 * par logo, ex. poitrine + manche) ; sans zone, Gemini cherche le logo sur toute l'image.
 */
import { useEffect, useRef, useState } from 'react'
import Dropzone from '@/components/ui/Dropzone'
import { canvasOf, COST_PER_LOGO, fixLogo, loadBitmap, logoUrl, toBlob, type FixResult, type Zone } from '@/lib/logoGemini'

const PALETTE = ['#F43F5E', '#22D3EE', '#F59E0B', '#22C55E', '#A855F7', '#3B82F6']
type ZoneItem = { id: number; logo: number; box: Zone }
type Log = FixResult & { label: string; error?: string }

export default function LogoUnit() {
  const [srcFiles, setSrcFiles] = useState<File[]>([])
  const [logoFiles, setLogoFiles] = useState<File[]>([])
  const [orig, setOrig] = useState<HTMLCanvasElement | null>(null)
  const [name, setName] = useState('visuel')
  const [zones, setZones] = useState<ZoneItem[]>([])
  const [active, setActive] = useState(0)
  const [exact, setExact] = useState(false)
  const [drawing, setDrawing] = useState<Zone | null>(null)
  const [busy, setBusy] = useState(false)
  const [step, setStep] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [logs, setLogs] = useState<Log[]>([])
  const [cost, setCost] = useState(0)
  const [result, setResult] = useState<{ canvas: HTMLCanvasElement; url: string; blob: Blob } | null>(null)
  const previewRef = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const zid = useRef(0)
  const urlCache = useRef(new Map<File, Promise<string>>())

  /* ----------- chargement ----------- */
  const setSource = (c: HTMLCanvasElement | null) => { setOrig(c); setZones([]); setLogs([]); setResult(null); setError(null) }
  const loadSource = async (files: File[]) => {
    setSrcFiles(files)
    if (!files[0]) { setSource(null); return }
    try {
      const bm = await loadBitmap(files[0])
      const c = canvasOf(bm.width, bm.height); c.getContext('2d')!.drawImage(bm, 0, 0); bm.close()
      setSource(c); setName(files[0].name.replace(/\.[^.]+$/, ''))
    } catch (e: any) { setError(`Visuel : ${e?.message ?? e}`) }
  }
  const loadLogos = (files: File[]) => {
    // garde les zones des logos encore présents (réindexées)
    const idx = logoFiles.map(f => files.indexOf(f))
    setZones(z => z.filter(x => idx[x.logo] >= 0).map(x => ({ ...x, logo: idx[x.logo] })))
    setLogoFiles(files); setActive(a => Math.min(a, Math.max(0, files.length - 1)))
  }

  /* ----------- aperçu + zones ----------- */
  useEffect(() => {
    const c = previewRef.current
    if (!c || !orig) return
    c.width = orig.width; c.height = orig.height
    const ctx = c.getContext('2d')!
    ctx.drawImage(orig, 0, 0)
    const lw = Math.max(2, orig.width / 400)
    ctx.lineWidth = lw; ctx.font = `bold ${Math.round(lw * 9)}px sans-serif`
    const draw = (b: Zone, color: string, label?: string, dashed = false) => {
      ctx.strokeStyle = color; ctx.setLineDash(dashed ? [lw * 3, lw * 2] : []); ctx.strokeRect(b.x, b.y, b.w, b.h); ctx.setLineDash([])
      if (label) { const tw = ctx.measureText(label).width; ctx.fillStyle = color; ctx.fillRect(b.x, b.y - lw * 11, tw + lw * 4, lw * 11); ctx.fillStyle = '#fff'; ctx.fillText(label, b.x + lw * 2, b.y - lw * 2.5) }
    }
    zones.forEach((z, i) => draw(z.box, PALETTE[z.logo % PALETTE.length], `${i + 1} · logo ${z.logo + 1}`))
    if (drawing) draw(drawing, PALETTE[active % PALETTE.length], undefined, true)
  }, [orig, zones, drawing, active])
  const toImg = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    return { x: Math.round(((e.clientX - r.left) / r.width) * (orig?.width ?? 1)), y: Math.round(((e.clientY - r.top) / r.height) * (orig?.height ?? 1)) }
  }
  const onDown = (e: React.MouseEvent<HTMLCanvasElement>) => { if (!busy && logoFiles.length) drag.current = toImg(e) }
  const onMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!drag.current) return
    const p = toImg(e), a = drag.current
    setDrawing({ x: Math.min(a.x, p.x), y: Math.min(a.y, p.y), w: Math.abs(p.x - a.x), h: Math.abs(p.y - a.y) })
  }
  const onUp = () => {
    if (drag.current && drawing && drawing.w > 3 && drawing.h > 3) setZones(z => [...z, { id: ++zid.current, logo: active, box: drawing }])
    drag.current = null; setDrawing(null)
  }

  /* ----------- traitement ----------- */
  // une tâche par zone dessinée ; un logo sans zone est cherché sur toute l'image
  const tasks = logoFiles.flatMap((_, li) => {
    const zs = zones.filter(z => z.logo === li)
    return zs.length ? zs.map(z => ({ logo: li, zone: z.box, n: zones.indexOf(z) + 1 })) : [{ logo: li, zone: undefined as Zone | undefined, n: 0 }]
  })

  const run = async () => {
    if (!orig || !logoFiles.length) return
    setBusy(true); setError(null); setLogs([]); setCost(0); setResult(null)
    const main = canvasOf(orig.width, orig.height); main.getContext('2d')!.drawImage(orig, 0, 0)
    let fixed = 0
    try {
      for (const [k, t] of tasks.entries()) {
        const f = logoFiles[t.logo]
        const label = `logo ${t.logo + 1} (${f.name})${t.zone ? ` · zone ${t.n}` : ' · recherche auto'}`
        const tag = `${k + 1}/${tasks.length} · ${label}`
        const log: Log = { label }
        const push = () => setLogs(l => [...l.filter(x => x.label !== label), { ...log }])
        try {
          let p = urlCache.current.get(f)
          if (!p) { p = logoUrl(f); urlCache.current.set(f, p) }
          const rUrl = await p.catch(e => { urlCache.current.delete(f); throw e })
          const r = await fixLogo(main, rUrl, {
            zone: t.zone, exact, onStep: s => setStep(`${tag} : ${s}`),
            onBefore: x => { Object.assign(log, x); push() }, addCost: c => setCost(v => v + c),
          })
          Object.assign(log, r); push()
          if (!r.skipped) fixed++
        } catch (e: any) {
          if (e?.cost) setCost(v => v + e.cost)
          log.error = e?.message ?? String(e); push()
        }
      }
      if (!fixed) throw new Error('Aucun logo corrigé.')
      const blob = await toBlob(main, 'image/jpeg', 0.95)
      setResult({ canvas: main, blob, url: URL.createObjectURL(blob) })
    } catch (e: any) { setError(e?.message ?? String(e)) }
    finally { setBusy(false); setStep('') }
  }

  const download = () => {
    if (!result) return
    const a = document.createElement('a'); a.href = result.url
    a.download = `${name.replace(/_logos_corriges(_\d+)?$/, '')}_logos_corriges.jpg`; a.click()
  }
  const continueOnResult = () => { if (result) { setSource(result.canvas); setName(n => n.replace(/_logos_corriges(_\d+)?$/, '') + '_logos_corriges') } }

  /* ----------- rendu ----------- */
  const box: React.CSSProperties = { background: '#fff', borderRadius: 12, padding: 16, marginBottom: 16, border: '1px solid rgba(13,74,92,0.1)' }
  const btn = (bg: string): React.CSSProperties => ({ background: bg, color: '#fff', border: 'none', borderRadius: 8, padding: '8px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' })
  const small: React.CSSProperties = { padding: '4px 8px', borderRadius: 6, border: '1px solid #D1D5DB', fontSize: 12, cursor: 'pointer', background: '#fff' }

  return (
    <div>
      <p style={{ fontSize: 13, color: '#6B7280', margin: '0 0 16px' }}>
        Même méthode que le BATCH, pour <strong>un visuel</strong> et <strong>un ou plusieurs logos</strong> : Gemini localise chaque logo, le redessine
        d&apos;après la photo du vrai logo, et seule la zone du logo est recollée (le reste de l&apos;image ne bouge pas).
        Pour aider, <strong>choisis un logo puis cliquer-glisser sur l&apos;aperçu</strong> autour de son emplacement (plusieurs zones possibles, ex. poitrine + manche).
        Un logo sans zone est cherché sur toute l&apos;image. Compter ~{COST_PER_LOGO.toFixed(2)} $ par zone / logo.
      </p>

      <div style={{ ...box, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Dropzone files={srcFiles} onChange={loadSource} accept="image/jpeg,image/png,image/webp" label="Visuel à corriger" hint="JPG, PNG, WEBP" minHeight={90} />
        <Dropzone multiple files={logoFiles} onChange={loadLogos} accept="image/png,image/jpeg,image/webp" label="Photos des vrais logos" hint="Une photo zoomée par logo différent" minHeight={90} />
      </div>

      {orig && (
        <div style={box}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
            <span style={{ fontSize: 12, color: '#374151' }}>Logo à placer :</span>
            {logoFiles.map((f, i) => {
              const c = PALETTE[i % PALETTE.length], nz = zones.filter(z => z.logo === i).length
              return (
                <button key={i} onClick={() => setActive(i)} disabled={busy} title={f.name}
                  style={{ ...small, display: 'flex', alignItems: 'center', gap: 6, border: `2px solid ${c}`, background: active === i ? c : '#fff', color: active === i ? '#fff' : '#111' }}>
                  <strong>logo {i + 1}</strong> <span style={{ maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                  <span>· {nz ? `${nz} zone${nz > 1 ? 's' : ''}` : 'auto'}</span>
                </button>
              )
            })}
            {!logoFiles.length && <span style={{ fontSize: 12, color: '#92400E' }}>ajoute au moins une photo de logo</span>}
            <div style={{ flex: 1 }} />
            <label style={{ fontSize: 12, color: '#374151' }} title="Coché : la zone dessinée est utilisée telle quelle (pas de localisation). Décoché : Gemini cherche le logo dans la zone.">
              <input type="checkbox" checked={exact} onChange={e => setExact(e.target.checked)} disabled={busy} /> zones = position exacte
            </label>
            {zones.length > 0 && <button onClick={() => setZones([])} style={small} disabled={busy}>✕ toutes les zones</button>}
            <button onClick={run} style={btn('#0D4A5C')} disabled={busy || !logoFiles.length}>
              {busy ? '⏳ En cours…' : `▶ Corriger (${tasks.length} correction${tasks.length > 1 ? 's' : ''} · ≈ ${(tasks.length * COST_PER_LOGO).toFixed(2)} $)`}
            </button>
          </div>
          {zones.length > 0 && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
              {zones.map((z, i) => (
                <span key={z.id} style={{ fontSize: 12, border: `1px solid ${PALETTE[z.logo % PALETTE.length]}`, borderRadius: 6, padding: '2px 6px', display: 'flex', gap: 4, alignItems: 'center' }}>
                  zone {i + 1} →
                  <select value={z.logo} disabled={busy} onChange={e => setZones(zs => zs.map(x => (x.id === z.id ? { ...x, logo: Number(e.target.value) } : x)))} style={{ fontSize: 12 }}>
                    {logoFiles.map((_, k) => <option key={k} value={k}>logo {k + 1}</option>)}
                  </select>
                  <button onClick={() => setZones(zs => zs.filter(x => x.id !== z.id))} disabled={busy} style={{ ...small, padding: '0 5px' }}>✕</button>
                </span>
              ))}
            </div>
          )}
          {(step || error || cost > 0) && (
            <div style={{ fontSize: 13, marginBottom: 8, color: error ? '#991B1B' : '#0D4A5C' }}>
              {error ? `⚠ ${error}` : step}{cost > 0 && <span style={{ color: '#374151' }}> · {cost.toFixed(3)} $ dépensés</span>}
            </div>
          )}
          <canvas ref={previewRef} onMouseDown={onDown} onMouseMove={onMove} onMouseUp={onUp} onMouseLeave={onUp}
            style={{ width: '100%', maxWidth: 700, cursor: busy ? 'wait' : logoFiles.length ? 'crosshair' : 'default', borderRadius: 6, display: 'block' }} />
        </div>
      )}

      {logs.length > 0 && (
        <div style={box}>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
            {logs.map(l => (
              <div key={l.label} style={{ fontSize: 11, color: '#6B7280' }}>
                <div style={{ marginBottom: 4 }}><strong>{l.label}</strong>{l.description ? ` — ${l.description}` : ''}</div>
                {l.skipped && <div>— logo introuvable sur le visuel : dessine sa zone puis relance</div>}
                <div style={{ display: 'flex', gap: 4 }}>
                  {l.before && <img src={l.before} alt="avant" title="avant" style={{ borderRadius: 4, maxHeight: 180 }} />}
                  {l.after && <img src={l.after} alt="après" title="après" style={{ borderRadius: 4, maxHeight: 180, outline: '2px solid #22C55E' }} />}
                </div>
                {l.error && <div style={{ color: '#991B1B', marginTop: 4 }}>⚠ {l.error}</div>}
              </div>
            ))}
          </div>
        </div>
      )}

      {result && (
        <div style={box}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
            <strong style={{ color: '#0D4A5C', alignSelf: 'center' }}>Résultat</strong>
            <div style={{ flex: 1 }} />
            <button onClick={download} style={btn('#0D4A5C')}>⬇ Télécharger</button>
            <button onClick={run} style={small} disabled={busy} title="Refaire depuis le visuel d'origine, avec les zones actuelles">↻ Refaire</button>
            <button onClick={continueOnResult} style={small} disabled={busy} title="Le résultat devient le visuel de départ (pour corriger encore un logo)">→ Continuer sur ce résultat</button>
          </div>
          <img src={result.url} alt="résultat" style={{ width: '100%', maxWidth: 700, borderRadius: 6, display: 'block' }} />
        </div>
      )}
    </div>
  )
}
