'use client'
/**
 * Onglet 🙂 Repasse Visage — un visuel + des photos de visage en gros plan. Les visages sont détectés et reliés aux
 * photos automatiquement (modifiable), puis refaits un par un ; seul l'ovale du visage est recollé sur le visuel.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import Dropzone from '@/components/ui/Dropzone'
import { canvasOf, loadBitmap, thumb, toBlob, type Zone } from '@/lib/logoGemini'
import { faceUrl, fixFace, matchFaces, type FaceModel, type Patch } from '@/lib/faceFix'

const PALETTE = ['#F43F5E', '#0891B2', '#D97706', '#16A34A', '#9333EA', '#2563EB']
const colorOf = (person: number) => (person ? PALETTE[(person - 1) % PALETTE.length] : '#6B7280')
type Ref = { id: number; file: File; url: string; person: number }
/** person 0 = ne pas toucher ; shown = version affichée (-1 : original) */
type Face = { id: number; box: Zone; person: number; description: string; versions: Patch[]; shown: number; busy?: boolean; error?: string }

export default function FaceFixTab() {
  const [src, setSrc] = useState<File[]>([])
  const [orig, setOrig] = useState<HTMLCanvasElement | null>(null)
  const [refs, setRefs] = useState<Ref[]>([])
  const [faces, setFacesState] = useState<Face[]>([])
  const facesRef = useRef<Face[]>([])
  const [model, setModel] = useState<FaceModel>('nb3')
  const [drawing, setDrawing] = useState<Zone | null>(null)
  const [boxesOn, setBoxesOn] = useState(true)
  const [step, setStep] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [cost, setCost] = useState(0)
  const previewRef = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const ids = useRef(0)
  const urls = useRef(new Map<File, Promise<string>>())
  const busy = !!step

  const setFaces = (f: Face[]) => { facesRef.current = f; setFacesState(f) }
  const patchFace = (id: number, p: Partial<Face>) => setFaces(facesRef.current.map(f => (f.id === id ? { ...f, ...p } : f)))

  /* ----------- chargement ----------- */
  const loadSource = async (files: File[]) => {
    if (busy) return
    setSrc(files); setFaces([]); setError(null); setInfo(null); setCost(0); setOrig(null)
    if (!files[0]) return
    try {
      const bm = await loadBitmap(files[0])
      const c = canvasOf(bm.width, bm.height); c.getContext('2d')!.drawImage(bm, 0, 0); bm.close()
      setOrig(c)
    } catch { setError('Visuel illisible : utilise un JPG, PNG ou WEBP.') }
  }
  /** Chaque nouvelle photo = une nouvelle personne, jusqu'à la détection ou un choix manuel. */
  const addRefs = (files: File[]) => {
    if (busy) return
    let next = Math.max(0, ...refs.map(r => r.person))
    setRefs([...refs, ...files.map(file => ({ id: ++ids.current, file, url: URL.createObjectURL(file), person: ++next }))].slice(0, 12))
  }
  /** Met à jour les photos ; un visage relié à une personne qui n'a plus de photo repasse à « ne pas toucher ». */
  const changeRefs = (next: Ref[]) => {
    setRefs(next)
    setFaces(facesRef.current.map(f => (f.person && !next.some(r => r.person === f.person) ? { ...f, person: 0 } : f)))
  }
  const removeRef = (r: Ref) => { URL.revokeObjectURL(r.url); changeRefs(refs.filter(x => x.id !== r.id)) }
  const persons = useMemo(() => [...new Set(refs.map(r => r.person))].sort((a, b) => a - b), [refs])

  /* ----------- composition : original + version choisie de chaque visage ----------- */
  const compose = (list: Face[], skip?: number) => {
    const c = canvasOf(orig!.width, orig!.height), ctx = c.getContext('2d')!
    ctx.drawImage(orig!, 0, 0)
    for (const f of list) { const v = f.id === skip ? undefined : f.versions[f.shown]; if (v) ctx.drawImage(v.canvas, v.x, v.y) }
    return c
  }
  const composed = useMemo(() => (orig ? compose(faces) : null), [orig, faces]) // eslint-disable-line react-hooks/exhaustive-deps
  const fixedCount = faces.filter(f => f.versions[f.shown]).length

  useEffect(() => {
    const c = previewRef.current
    if (!c || !composed) return
    if (c.width !== composed.width || c.height !== composed.height) { c.width = composed.width; c.height = composed.height }
    const ctx = c.getContext('2d')!
    ctx.drawImage(composed, 0, 0)
    const lw = Math.max(2, composed.width / 400)
    ctx.lineWidth = lw; ctx.font = `bold ${Math.round(lw * 9)}px sans-serif`
    if (boxesOn) faces.forEach((f, i) => {
      const { x, y, w, h } = f.box, label = `${i + 1}`
      ctx.strokeStyle = ctx.fillStyle = colorOf(f.person); ctx.strokeRect(x, y, w, h)
      const ty = Math.max(0, y - lw * 11)
      ctx.fillRect(x, ty, ctx.measureText(label).width + lw * 4, lw * 11); ctx.fillStyle = '#fff'; ctx.fillText(label, x + lw * 2, ty + lw * 8.5)
    })
    if (drawing) { ctx.strokeStyle = '#0D4A5C'; ctx.setLineDash([lw * 3, lw * 2]); ctx.strokeRect(drawing.x, drawing.y, drawing.w, drawing.h); ctx.setLineDash([]) }
  }, [composed, faces, drawing, boxesOn])

  const toImg = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    return { x: Math.round(((e.clientX - r.left) / r.width) * orig!.width), y: Math.round(((e.clientY - r.top) / r.height) * orig!.height) }
  }
  const onMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const a = drag.current; if (!a) return
    const p = toImg(e)
    setDrawing({ x: Math.min(a.x, p.x), y: Math.min(a.y, p.y), w: Math.abs(p.x - a.x), h: Math.abs(p.y - a.y) })
  }
  const onUp = () => {
    if (drag.current && drawing && drawing.w > 8 && drawing.h > 8)
      setFaces([...facesRef.current, { id: ++ids.current, box: drawing, person: persons.length === 1 ? persons[0] : 0, description: 'zone dessinée', versions: [], shown: -1 }])
    drag.current = null; setDrawing(null)
  }

  /* ----------- détection + retouche ----------- */
  const detect = async () => {
    if (!orig || !refs.length || busy) return
    if (facesRef.current.some(f => f.versions.length) && !window.confirm('Relancer la détection efface les visages déjà retouchés. Continuer ?')) return
    setStep('Détection des visages…'); setError(null); setInfo(null)
    try {
      const m = await matchFaces(orig, refs.map(r => r.file))
      setCost(c => c + m.cost)
      setRefs(refs.map((r, i) => ({ ...r, person: m.refs[i] ?? r.person })))
      // Une seule personne et un seul visage : le lien est évident
      const only = new Set(m.refs).size === 1 && m.faces.length === 1 ? m.refs[0] : 0
      setFaces(m.faces.map(f => ({
        id: ++ids.current, person: f.person || only, description: f.description, versions: [], shown: -1,
        box: { x: f.box[0] * orig.width, y: f.box[1] * orig.height, w: (f.box[2] - f.box[0]) * orig.width, h: (f.box[3] - f.box[1]) * orig.height },
      })))
      const n = m.faces.length, linked = m.faces.filter(f => f.person || only).length
      setInfo(n ? `${n} visage${n > 1 ? 's' : ''} trouvé${n > 1 ? 's' : ''}, ${linked} relié${linked > 1 ? 's' : ''} à une photo. Vérifie les liens avant de lancer.`
        : 'Aucun visage trouvé : entoure-le à la souris sur l’aperçu.')
    } catch (e: any) { if (e?.cost) setCost(c => c + e.cost); setError(e?.message ?? String(e)) }
    finally { setStep('') }
  }

  const run = async (targets: Face[]) => {
    if (!orig || busy || !targets.length) return
    setError(null); setInfo(null)
    for (const [k, t] of targets.entries()) {
      setStep(`Visage ${facesRef.current.findIndex(f => f.id === t.id) + 1}${targets.length > 1 ? ` (${k + 1}/${targets.length})` : ''} : retouche en cours, 30 s à 1 min…`)
      patchFace(t.id, { busy: true, error: undefined })
      try {
        const refUrls = await Promise.all(refs.filter(r => r.person === t.person).slice(0, 3).map(r => {
          let p = urls.current.get(r.file)
          if (!p) { p = faceUrl(r.file); p.catch(() => urls.current.delete(r.file)); urls.current.set(r.file, p) }
          return p
        }))
        // Repart toujours du visage d'origine : pas de perte cumulée quand on refait
        const v = await fixFace(compose(facesRef.current, t.id), t.box, refUrls, model, c => setCost(x => x + c))
        const versions = [...(facesRef.current.find(f => f.id === t.id)?.versions ?? []), v]
        patchFace(t.id, { versions, shown: versions.length - 1, busy: false })
      } catch (e: any) { patchFace(t.id, { busy: false, error: e?.message ?? String(e) }) }
    }
    setStep('')
  }

  const download = async () => {
    if (!composed) return
    try {
      const png = src[0]?.type === 'image/png'
      const url = URL.createObjectURL(await toBlob(composed, png ? 'image/png' : 'image/jpeg', 0.97))
      const a = document.createElement('a'); a.href = url
      a.download = `${(src[0]?.name ?? 'visuel').replace(/\.[^.]+$/, '')}_visage.${png ? 'png' : 'jpg'}`; a.click()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
    } catch (e: any) { setError(e?.message ?? String(e)) }
  }

  const todo = faces.filter(f => f.person && !f.versions.length)

  /* ----------- rendu ----------- */
  const card: React.CSSProperties = { background: '#fff', borderRadius: 12, padding: 16, marginBottom: 16, border: '1px solid rgba(13,74,92,0.1)' }
  const btn = (on: boolean): React.CSSProperties => ({ background: on ? '#0D4A5C' : '#9CA3AF', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 14px', fontSize: 13, fontWeight: 600, cursor: on ? 'pointer' : 'not-allowed' })
  const small: React.CSSProperties = { padding: '4px 8px', borderRadius: 6, border: '1px solid #D1D5DB', fontSize: 12, cursor: 'pointer', background: '#fff' }

  return (
    <div style={{ maxWidth: 1200 }}>
      <h2 style={{ margin: '0 0 4px', color: '#0D4A5C' }}>🙂 Repasse Visage</h2>
      <p style={{ fontSize: 13, color: '#6B7280', margin: '0 0 16px' }}>
        Refait les visages d&apos;un visuel d&apos;après des photos de visage nettes, en gros plan. Seul l&apos;ovale du visage est recollé : le reste du visuel ne bouge pas.
        Plusieurs personnes possibles, et jusqu&apos;à 3 photos utilisées par personne.
      </p>

      <div style={{ ...card, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Dropzone files={src} onChange={loadSource} accept="image/jpeg,image/png,image/webp" label="1 — Visuel à retoucher" hint="JPG, PNG, WEBP" minHeight={90} />
        <div>
          <Dropzone multiple files={[]} onChange={addRefs} accept="image/jpeg,image/png,image/webp" label="2 — Photos des visages" hint="Gros plans nets, une ou plusieurs par personne" minHeight={90} />
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
            {refs.map(r => (
              <div key={r.id} style={{ width: 104, border: `2px solid ${colorOf(r.person)}`, borderRadius: 8, overflow: 'hidden', position: 'relative' }}>
                <img src={r.url} alt={r.file.name} title={r.file.name} style={{ width: '100%', height: 104, objectFit: 'cover', display: 'block' }} />
                <button onClick={() => removeRef(r)} disabled={busy} aria-label={`Retirer ${r.file.name}`} style={{ ...small, position: 'absolute', top: 3, right: 3, padding: '0 5px' }}>✕</button>
                <select value={r.person} disabled={busy} aria-label={`Personne de ${r.file.name}`} style={{ width: '100%', fontSize: 11, border: 'none', padding: 3 }}
                        onChange={e => changeRefs(refs.map(x => (x.id === r.id ? { ...x, person: +e.target.value } : x)))}>
                  {Array.from({ length: Math.max(refs.length, ...persons) }, (_, i) => i + 1).map(p => <option key={p} value={p}>Personne {p}</option>)}
                </select>
              </div>
            ))}
          </div>
        </div>
      </div>

      {error && !orig && <div style={{ ...card, color: '#991B1B', fontSize: 13 }}>⚠ {error}</div>}

      {orig && (
        <div style={card}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
            <button onClick={detect} disabled={busy || !refs.length} style={btn(!busy && !!refs.length)}>🔍 {faces.length ? 'Relancer la détection' : 'Détecter et relier les visages'}</button>
            <button onClick={() => run(todo)} disabled={busy || !todo.length} style={btn(!busy && !!todo.length)}>▶ Retoucher {todo.length} visage{todo.length > 1 ? 's' : ''}</button>
            <select value={model} onChange={e => setModel(e.target.value as FaceModel)} disabled={busy} aria-label="Modèle" style={small}>
              <option value="nb3">Nano Banana 3</option>
              <option value="pro">Gemini Pro</option>
            </select>
            <div style={{ flex: 1 }} />
            <label style={{ fontSize: 12, color: '#374151' }}><input type="checkbox" checked={boxesOn} onChange={e => setBoxesOn(e.target.checked)} /> cadres</label>
            <button onClick={download} disabled={busy || !fixedCount} style={btn(!busy && !!fixedCount)}>⬇ Télécharger</button>
          </div>
          <div style={{ fontSize: 13, marginBottom: 8, color: error ? '#991B1B' : '#0D4A5C' }}>
            {step ? `⏳ ${step}` : error ? `⚠ ${error}` : info ?? (!refs.length ? 'Ajoute au moins une photo de visage.' : !faces.length ? 'Lance la détection, ou entoure un visage à la souris sur l’aperçu.' : '')}
            {cost > 0 && <span style={{ color: '#6B7280' }}> · ≈ {cost.toFixed(2)} $ dépensés (au tarif Gemini Pro)</span>}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: faces.length ? 'minmax(0, 3fr) minmax(280px, 2fr)' : '1fr', gap: 16, alignItems: 'start' }}>
            <canvas ref={previewRef} onMouseDown={e => { if (!busy) drag.current = toImg(e) }} onMouseMove={onMove} onMouseUp={onUp} onMouseLeave={onUp}
              style={{ maxWidth: '100%', maxHeight: '80vh', cursor: busy ? 'wait' : 'crosshair', borderRadius: 6, display: 'block' }} />
            {faces.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {faces.map((f, i) => (
                  <FaceCard key={f.id} n={i + 1} face={f} orig={orig}>
                    <select value={f.person} disabled={busy} aria-label={`Visage ${i + 1}`} onChange={e => patchFace(f.id, { person: +e.target.value })} style={{ ...small, fontWeight: 600 }}>
                      <option value={0}>Ne pas toucher</option>
                      {persons.map(p => <option key={p} value={p}>Personne {p}</option>)}
                    </select>
                    {f.person > 0 && refs.filter(r => r.person === f.person).slice(0, 3).map(r => <img key={r.id} src={r.url} alt="" style={{ width: 26, height: 26, objectFit: 'cover', borderRadius: 4 }} />)}
                    <button onClick={() => run([f])} disabled={busy || !f.person} style={{ ...small, opacity: busy || !f.person ? 0.5 : 1 }}>{f.versions.length ? '↻ Refaire' : '▶ Retoucher'}</button>
                    <button onClick={() => setFaces(faces.filter(x => x.id !== f.id))} disabled={busy} style={small} aria-label={`Retirer le visage ${i + 1}`}>✕</button>
                    {f.versions.length > 0 && (
                      <div style={{ width: '100%', display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {[-1, ...f.versions.map((_, v) => v)].map(v => (
                          <button key={v} onClick={() => patchFace(f.id, { shown: v })} style={{ ...small, background: f.shown === v ? '#0D4A5C' : '#fff', color: f.shown === v ? '#fff' : '#374151' }}>{v < 0 ? 'Original' : `Version ${v + 1}`}</button>
                        ))}
                      </div>
                    )}
                  </FaceCard>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function FaceCard({ n, face, orig, children }: { n: number; face: Face; orig: HTMLCanvasElement; children: React.ReactNode }) {
  const { box, versions, shown } = face
  const version = versions[shown]
  const [before, after] = useMemo(() => {
    const m = 0.35 * Math.max(box.w, box.h)
    const x = Math.max(0, box.x - m), y = Math.max(0, box.y - m)
    const w = Math.min(orig.width - x, box.w + 2 * m), h = Math.min(orig.height - y, box.h + 2 * m)
    const view = (p?: Patch) => {
      const c = canvasOf(Math.round(w), Math.round(h)), ctx = c.getContext('2d')!
      ctx.drawImage(orig, -x, -y); if (p) ctx.drawImage(p.canvas, p.x - x, p.y - y)
      return thumb(c, 0, 0, c.width, c.height)
    }
    return [view(), version ? view(version) : null]
  }, [box, orig, version])
  const img: React.CSSProperties = { borderRadius: 6, maxWidth: '50%', maxHeight: 180 }
  return (
    <div style={{ border: `2px solid ${colorOf(face.person)}`, borderRadius: 10, padding: 10 }}>
      <div style={{ fontSize: 12, color: '#374151', marginBottom: 6 }}><strong>Visage {n}</strong>{face.description ? ` — ${face.description}` : ''}{face.busy ? ' · ⏳' : ''}</div>
      <div style={{ display: 'flex', gap: 4, marginBottom: 6 }}>
        <img src={before} alt="avant" title="avant" style={img} />
        {after && <img src={after} alt="après" title="après" style={{ ...img, outline: '2px solid #22C55E' }} />}
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>{children}</div>
      {version?.warning && <div style={{ fontSize: 12, color: '#92400E', marginTop: 6 }}>⚠ {version.warning}</div>}
      {face.error && <div style={{ fontSize: 12, color: '#991B1B', marginTop: 6 }}>⚠ {face.error}</div>}
    </div>
  )
}
