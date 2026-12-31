'use client'
/**
 * Onglet 🍃 Nature Morte — génère des visuels still-life adaptatifs à partir d'un ZIP Notion.
 *
 * Pour chaque ligne du CSV LOOK :
 *   - Envoie à /api/studio/nature-morte les inputs présents (produits + éventuel reference/decors/model)
 *   - Le prompt Gemini s'adapte automatiquement ; il s'affiche sous chaque visuel et peut être modifié avant de relancer
 *   - Chaque relance ajoute une version, sans effacer les précédentes
 */
import { useMemo, useRef, useState } from 'react'
import JSZip from 'jszip'
import { upload } from '@vercel/blob/client'
import Dropzone from '@/components/ui/Dropzone'
import { buildNatureMortePrompt } from '@/lib/natureMortePrompt'
import { compressImage } from '@/lib/compressImage'
import { parseNatureMorteExport, type NatureMorteTask, type NatureMorteExport } from '@/lib/notion/parseNatureMorteExport'

type TaskStatus = 'pending' | 'running' | 'done' | 'saved' | 'error' | 'skipped'

type Version = { url: string; prompt: string; ratio: string; quality: string }

type State = {
  task:      NatureMorteTask
  status:    TaskStatus
  enabled:   boolean
  imageUrl?: string        // version affichée (et mise dans le ZIP)
  versions:  Version[]
  prompt?:   string        // prompt modifié à la main ; absent = prompt automatique
  open?:     boolean       // prompt affiché
  error?:    string
}

const autoPrompt = (t: NatureMorteTask) => buildNatureMortePrompt({
  sku: t.sku, nRefs: t.referenceFiles.length,
  decors: !!t.decorsFile, decorsName: t.decorsName ?? '',
  model: !!(t.modelBodyFile || t.modelFaceFile), modelName: t.modelName ?? '',
  description: t.description ?? '',
})

/** Une seule URL d'aperçu par fichier : l'onglet se redessine à chaque lettre tapée dans un prompt. */
const previews = new WeakMap<File, string>()
const previewOf = (f: File) => {
  let u = previews.get(f)
  if (!u) { u = URL.createObjectURL(f); previews.set(f, u) }
  return u
}

function sanitizeFilename(s: string): string {
  return s
    .replace(/[\/\\:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 80) || 'visual'
}

async function ensureWritePermission(handle: any): Promise<boolean> {
  try {
    const opts = { mode: 'readwrite' as const }
    const q = await handle.queryPermission?.(opts) ?? 'prompt'
    if (q === 'granted') return true
    const r = await handle.requestPermission?.(opts) ?? 'denied'
    return r === 'granted'
  } catch { return false }
}

export default function NatureMorteTab() {
  const [zips, setZips]           = useState<File[]>([])
  const [parsing, setParsing]     = useState(false)
  const [parsed, setParsed]       = useState<NatureMorteExport | null>(null)
  const [states, setStates]       = useState<State[]>([])
  const statesRef                 = useRef<State[]>([])
  const [error, setError]         = useState<string | null>(null)
  const [progress, setProgress]   = useState('')

  // Paramètres globaux
  const [ratio, setRatio]         = useState('3:4')
  const [quality, setQuality]     = useState('2K')
  const [concurrency, setConcurrency] = useState(2)
  const [running, setRunning]     = useState(false)
  const [zipping, setZipping]     = useState(false)

  // Dossier sortie
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const outputDirHandleRef = useRef<any | null>(null)
  const [outputDirName, setOutputDirName] = useState<string | null>(null)
  const [savedCount, setSavedCount] = useState(0)

  /* ----------- Parse ZIP ----------- */
  const handleZipChange = async (files: File[]) => {
    setZips(files)
    setError(null)
    setParsed(null)
    setStates([])
    if (files.length === 0) return
    setParsing(true)
    setProgress('Lecture du ZIP…')
    try {
      const res = await parseNatureMorteExport(files[0], (msg) => setProgress(msg))
      setParsed(res)
      const newStates: State[] = res.tasks.map(t => ({ task: t, status: 'pending', enabled: true, versions: [] }))
      setStates(newStates)
      statesRef.current = newStates
    } catch (e: any) {
      setError(e?.message ?? String(e))
    } finally {
      setParsing(false)
      setProgress('')
    }
  }

  /* ----------- Dossier sortie ----------- */
  const pickOutputDir = async () => {
    try {
      // @ts-ignore
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' })
      const ok = await ensureWritePermission(handle)
      if (!ok) { setError('Permission readwrite refusée.'); return }
      outputDirHandleRef.current = handle
      setOutputDirName(handle.name ?? 'dossier')
      setSavedCount(0)
    } catch (e: any) {
      if (e?.name !== 'AbortError') setError(`Sélection dossier : ${e?.message ?? e}`)
    }
  }
  const clearOutputDir = () => {
    outputDirHandleRef.current = null
    setOutputDirName(null)
    setSavedCount(0)
  }

  /** Une relance s'enregistre sous un nouveau nom (_v2, _v3…) : la version précédente reste dans le dossier. */
  const writeToOutputDir = async (task: NatureMorteTask, imageUrl: string, version: number): Promise<boolean> => {
    const handle = outputDirHandleRef.current
    if (!handle) return false
    try {
      const resp = await fetch(imageUrl)
      if (!resp.ok) throw new Error(`Fetch HTTP ${resp.status}`)
      const blob = await resp.blob()
      const ext = (blob.type.match(/^image\/(\w+)/) ?? [])[1]?.replace('jpeg', 'jpg') ?? 'jpg'
      const filename = `${sanitizeFilename(task.sku)}_${task.id}${version > 1 ? `_v${version}` : ''}.${ext}`
      const fileHandle = await handle.getFileHandle(filename, { create: true })
      const writable = await fileHandle.createWritable()
      await writable.write(blob)
      await writable.close()
      return true
    } catch (e: any) {
      console.warn('[NatureMorte] write failed', e?.message)
      return false
    }
  }

  /* ----------- ZIP download (toutes les images générées) ----------- */
  const downloadZip = async () => {
    const doneStates = statesRef.current.filter(s => s.imageUrl)
    if (doneStates.length === 0) {
      setError('Aucun visuel généré à empaqueter.')
      return
    }
    setZipping(true)
    setError(null)
    try {
      const zip = new JSZip()
      const usedNames = new Set<string>()
      for (const s of doneStates) {
        try {
          const resp = await fetch(s.imageUrl!)
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
          const blob = await resp.blob()
          const ext = (blob.type.match(/^image\/(\w+)/) ?? [])[1]?.replace('jpeg', 'jpg') ?? 'jpg'
          const baseName = `${sanitizeFilename(s.task.sku)}_${s.task.id}`
          let filename = `${baseName}.${ext}`
          let n = 2
          while (usedNames.has(filename)) {
            filename = `${baseName}_${n}.${ext}`
            n++
          }
          usedNames.add(filename)
          zip.file(filename, blob)
        } catch (e: any) {
          console.warn('[NatureMorte] zip skip', s.task.sku, e)
        }
      }
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `nature_morte_${Date.now()}.zip`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
    } catch (e: any) {
      setError(`ZIP : ${e?.message ?? e}`)
    } finally {
      setZipping(false)
    }
  }

  /* ----------- Toggles ----------- */
  const toggleTask = (taskId: string) => {
    setStates(prev => {
      const next = prev.map(s => s.task.id === taskId ? { ...s, enabled: !s.enabled } : s)
      statesRef.current = next
      return next
    })
  }
  const setAllEnabled = (value: boolean) => {
    setStates(prev => {
      const next = prev.map(s => ({ ...s, enabled: value }))
      statesRef.current = next
      return next
    })
  }

  /* ----------- Génération ----------- */
  /** Modifie une tâche ; sans effet si un autre ZIP a été chargé entre-temps. */
  const patch = (task: NatureMorteTask, p: Partial<State>) => {
    const next = statesRef.current.map(s => (s.task === task ? { ...s, ...p } : s))
    statesRef.current = next
    setStates(next)
  }

  // === UPLOAD DIRECT VERS VERCEL BLOB (aucune limite de taille) ===
  // Le navigateur envoie chaque image vers Blob, l'API ne reçoit que les URLs.
  // Chaque fichier n'est envoyé qu'une fois : une relance réutilise les mêmes URLs.
  const compress = async (f: File) => {
    try {
      const out = await compressImage(f, { maxSide: 1600, quality: 0.85, maxBytes: 500_000 })
      // Vérifie que la conversion JPEG a bien eu lieu. Si le fichier ressort
      // avec un type non-standard (TIFF, BMP — non décodables par le canvas),
      // on le signale mais on le laisse passer (le serveur le re-convertira).
      if (out.type !== 'image/jpeg' && out.type !== 'image/png' && out.type !== 'image/webp') {
        console.warn(`[NatureMorte] ${f.name} : conversion JPEG échouée (type=${out.type}) — envoi tel quel`)
      }
      return out
    } catch (e) {
      console.warn(`[NatureMorte] compress failed pour ${f.name}, envoi original`, e)
      return f
    }
  }
  const uploads = useRef(new WeakMap<File, Promise<string>>())
  const uploadToBlob = (f: File): Promise<string> => {
    let p = uploads.current.get(f)
    if (!p) {
      p = (async () => {
        const compressed = await compress(f)
        const blob = await upload(`nature-morte-inputs/${Date.now()}-${compressed.name}`, compressed, {
          access: 'public',
          handleUploadUrl: '/api/blob-upload',
          contentType: compressed.type || 'application/octet-stream',
        })
        return blob.url
      })()
      p.catch(() => uploads.current.delete(f))
      uploads.current.set(f, p)
    }
    return p
  }

  /** Génère (ou relance) un visuel avec le prompt affiché. */
  const generateOne = async (t: NatureMorteTask) => {
    const start = statesRef.current.find(s => s.task === t)
    if (!start || start.status === 'running') return
    const auto = autoPrompt(t)
    const prompt = start.prompt?.trim() ? start.prompt : auto
    patch(t, { status: 'running', error: undefined })
    try {
      const productUrls = await Promise.all(t.productFiles.map(uploadToBlob))
      const referenceUrls = await Promise.all(t.referenceFiles.map(uploadToBlob))
      const decorsUrl    = t.decorsFile    ? await uploadToBlob(t.decorsFile)    : null
      const modelBodyUrl = t.modelBodyFile ? await uploadToBlob(t.modelBodyFile) : null
      const modelFaceUrl = t.modelFaceFile ? await uploadToBlob(t.modelFaceFile) : null

      const resp = await fetch('/api/studio/nature-morte', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productUrls, referenceUrls, decorsUrl, modelBodyUrl, modelFaceUrl,
          modelName:  t.modelName  ?? '',
          decorsName: t.decorsName ?? '',
          description: t.description ?? '',
          prompt: prompt === auto ? undefined : prompt,
          sku: t.sku, ratio, quality,
        }),
      })
      // Réponse pas forcément JSON en cas d'erreur Vercel (413, 502, etc.)
      const rawText = await resp.text()
      let json: any
      try { json = JSON.parse(rawText) }
      catch {
        // HTML brut de Vercel : "Request Entity Too Large" (413), "Bad Gateway" (502), etc.
        const shortMsg = rawText.replace(/<[^>]+>/g, ' ').trim().slice(0, 200)
        if (resp.status === 413) throw new Error(`413 Trop volumineux : la requête dépasse 4.5 MB (Vercel). Baisse le nombre d'images ou compresse davantage. ${shortMsg}`)
        throw new Error(`HTTP ${resp.status} : ${shortMsg}`)
      }
      if (!resp.ok) throw new Error(json.error || `HTTP ${resp.status}`)
      const url = json.imageUrl
      if (!url) throw new Error('Réponse sans URL.')

      const versions = [...(statesRef.current.find(s => s.task === t)?.versions ?? []), { url, prompt, ratio, quality }]
      patch(t, { status: 'done', imageUrl: url, versions })
      if (outputDirHandleRef.current && await writeToOutputDir(t, url, versions.length)) {
        setSavedCount(c => c + 1)
        patch(t, { status: 'saved' })
      }
    } catch (e: any) {
      // Une relance ratée garde le visuel précédent
      patch(t, { status: start.versions.length ? 'done' : 'error', error: e?.message ?? String(e) })
    }
  }

  const runGeneration = async () => {
    if (running) return
    if (statesRef.current.length === 0) { setError('Aucune task. Drop un ZIP Notion.'); return }
    setRunning(true)
    setError(null)
    const todo = statesRef.current.filter(s => s.enabled && !s.imageUrl && s.status !== 'running').map(s => s.task)

    const pool = Math.max(1, Math.min(concurrency, 6))
    let cursor = 0
    const workers = Array.from({ length: pool }, async () => {
      while (cursor < todo.length) {
        const my = cursor++
        setProgress(`Génération ${my + 1}/${todo.length}…`)
        await generateOne(todo[my])
      }
    })
    await Promise.all(workers)
    setProgress('')
    setRunning(false)
  }

  const stats = useMemo(() => {
    const total   = states.length
    const enabled = states.filter(s => s.enabled).length
    const done    = states.filter(s => s.imageUrl).length
    const saved   = states.filter(s => s.status === 'saved').length
    const errors  = states.filter(s => s.status === 'error').length
    const runningN= states.filter(s => s.status === 'running').length
    const toRun   = states.filter(s => s.enabled && !s.imageUrl && s.status !== 'running').length
    return { total, enabled, done, saved, errors, running: runningN, toRun }
  }, [states])

  /* ----------- Styles ----------- */
  const card: React.CSSProperties = {
    border: '1px solid #E5E7EB', borderRadius: 12, padding: 16, background: '#fff',
    boxShadow: '0 1px 2px rgba(0,0,0,0.04)',
  }
  const label: React.CSSProperties = {
    fontSize: 12, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.05em',
    fontWeight: 600, marginBottom: 6,
  }
  const inp: React.CSSProperties = {
    border: '1px solid #D1D5DB', borderRadius: 8, padding: '6px 10px',
    fontSize: 14, minHeight: 34, background: '#fff', width: '100%',
  }
  const btn = (bg: string, color: string = '#fff'): React.CSSProperties => ({
    background: bg, color, border: 'none', borderRadius: 8,
    padding: '8px 16px', fontWeight: 600, fontSize: 14, cursor: 'pointer',
  })
  const pill = (bg: string, color: string = '#fff'): React.CSSProperties => ({
    background: bg, color, borderRadius: 999, padding: '2px 8px',
    fontSize: 10, fontWeight: 600, letterSpacing: '0.04em', textTransform: 'uppercase',
  })

  /** Versions, prompt utilisé (modifiable) et relance, sous chaque visuel. */
  const renderPrompt = (s: State) => {
    const t = s.task
    const auto = autoPrompt(t)
    const text = s.prompt ?? auto
    const shown = s.versions.find(v => v.url === s.imageUrl)
    const busy = s.status === 'running'
    const small = (bg: string, color = '#fff', off = false): React.CSSProperties => ({ ...btn(bg, color), padding: '4px 10px', fontSize: 11, opacity: off ? 0.5 : 1, cursor: off ? 'not-allowed' : 'pointer' })
    return (
      <div style={{ marginTop: 8 }}>
        {s.versions.length > 1 && (
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 6 }}>
            {s.versions.map((v, i) => (
              <button key={v.url} onClick={() => patch(t, { imageUrl: v.url })} title={`${v.ratio} · ${v.quality}${v.prompt === auto ? ' · prompt d’origine' : ' · prompt modifié'}`}
                      style={{ ...small(v.url === s.imageUrl ? '#0D4A5C' : '#E5E7EB', v.url === s.imageUrl ? '#fff' : '#374151'), padding: '2px 8px' }}>v{i + 1}</button>
            ))}
          </div>
        )}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <button onClick={() => patch(t, { open: !s.open })} style={small('#E5E7EB', '#374151')}>{s.open ? '▴ Masquer le prompt' : '📝 Prompt'}</button>
          <button onClick={() => generateOne(t)} disabled={busy || !text.trim()} style={small('#0D4A5C', '#fff', busy || !text.trim())}
                  title={`Avec le prompt affiché, en ${ratio} et ${quality}`}>{busy ? '⏳ En cours…' : s.versions.length ? '↻ Relancer' : '▶ Générer'}</button>
          {text !== auto && <span style={{ fontSize: 10, color: '#92400E' }}>prompt modifié</span>}
        </div>
        {s.open && (
          <>
            <textarea value={text} disabled={busy} onChange={e => patch(t, { prompt: e.target.value })} aria-label={`Prompt de ${t.sku}`}
                      style={{ ...inp, minHeight: 340, marginTop: 8, fontSize: 12, lineHeight: 1.5, fontFamily: 'system-ui', boxSizing: 'border-box', resize: 'vertical' }} />
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginTop: 4 }}>
              {text !== auto && <button disabled={busy} onClick={() => patch(t, { prompt: undefined })} style={small('#E5E7EB', '#374151', busy)}>Revenir au prompt d&apos;origine</button>}
              {shown && shown.prompt !== text && <button disabled={busy} onClick={() => patch(t, { prompt: shown.prompt === auto ? undefined : shown.prompt })} style={small('#E5E7EB', '#374151', busy)}>Reprendre le prompt de la version affichée</button>}
              <span style={{ fontSize: 11, color: '#6B7280' }}>Les images (produits, inspirations, décor, mannequin) sont jointes automatiquement.</span>
            </div>
          </>
        )}
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={card}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <span style={{ fontSize: 22 }}>🍃</span>
          <h2 style={{ margin: 0, color: '#0D4A5C', fontSize: 18 }}>
            Nature Morte — Batch Notion adaptatif
          </h2>
        </div>
        <p style={{ fontSize: 13, color: '#6B7280', margin: 0 }}>
          Drop un ZIP Notion "LOOK (LIFESTYLE)". Chaque ligne = 1 nature morte.
          Le prompt s'adapte selon les colonnes remplies : <em>produits (obligatoires) + éventuel(le) REFERENCE, Decors, Model, Description</em>.
          Sous chaque visuel, « Prompt » affiche le texte envoyé : modifie-le puis relance, les anciennes versions restent disponibles.
        </p>
      </div>

      <div style={card}>
        <div style={label}>1 — ZIP Notion</div>
        <Dropzone files={zips} onChange={handleZipChange} accept=".zip" multiple={false}
                  label="Drop le ZIP Notion ici" hint="Export complet avec Decors + Models Definition" />
        {parsing && <div style={{ marginTop: 8, fontSize: 13, color: '#0D4A5C' }}>⏳ {progress}</div>}
        {parsed && (
          <div style={{ marginTop: 8, fontSize: 12, color: '#374151',
                        background: '#F9FAFB', padding: 8, borderRadius: 6 }}>
            ✓ {parsed.tasks.length} nature morte(s) prête(s).
            {parsed.warnings.length > 0 && (
              <details style={{ marginTop: 4 }}>
                <summary style={{ cursor: 'pointer', fontSize: 11 }}>{parsed.warnings.length} info(s)</summary>
                <ul style={{ fontSize: 11, color: '#6B7280', margin: '4px 0', paddingLeft: 16 }}>
                  {parsed.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              </details>
            )}
          </div>
        )}
      </div>

      <div style={card}>
        <div style={label}>2 — Paramètres globaux</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12 }}>
          <div>
            <div style={{ fontSize: 11, color: '#6B7280', marginBottom: 4 }}>Ratio</div>
            <select value={ratio} onChange={e => setRatio(e.target.value)} style={inp}>
              <option value="3:4">3:4</option>
              <option value="4:5">4:5 (Insta feed)</option>
              <option value="2:3">2:3</option>
              <option value="1:1">1:1</option>
              <option value="9:16">9:16</option>
              <option value="4:3">4:3</option>
              <option value="16:9">16:9</option>
            </select>
          </div>
          <div>
            <div style={{ fontSize: 11, color: '#6B7280', marginBottom: 4 }}>Qualité</div>
            <select value={quality} onChange={e => setQuality(e.target.value)} style={inp}>
              <option value="1K">1K</option>
              <option value="2K">2K</option>
              <option value="4K">4K</option>
            </select>
          </div>
          <div>
            <div style={{ fontSize: 11, color: '#6B7280', marginBottom: 4 }}>Parallèle</div>
            <select value={concurrency} onChange={e => setConcurrency(parseInt(e.target.value, 10))} style={inp}>
              <option value={1}>1</option>
              <option value={2}>2</option>
              <option value={3}>3</option>
              <option value={4}>4</option>
            </select>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
            <button onClick={pickOutputDir} style={btn('#0D4A5C')}>
              📁 {outputDirName ? outputDirName : 'Dossier sortie'}
            </button>
            {outputDirName && (
              <button onClick={clearOutputDir} style={{ ...btn('#F3F4F6', '#374151'), marginTop: 4, fontSize: 11, padding: '4px 8px' }}>
                ✕ Retirer · {savedCount} sauvé(s)
              </button>
            )}
          </div>
        </div>
      </div>

      {states.length > 0 && (
        <div style={card}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, gap: 8, flexWrap: 'wrap' }}>
            <div style={label}>
              3 — Tâches ({stats.enabled}/{stats.total} · ✓ {stats.done} · 💾 {stats.saved} · ⏳ {stats.running} · ✕ {stats.errors})
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button onClick={() => setAllEnabled(true)}  style={btn('#E5E7EB', '#374151')}>☑ Tout cocher</button>
              <button onClick={() => setAllEnabled(false)} style={btn('#E5E7EB', '#374151')}>☐ Tout décocher</button>
              <button onClick={runGeneration} disabled={running || stats.toRun === 0}
                      style={{ ...btn(running || stats.toRun === 0 ? '#9CA3AF' : '#0D4A5C'),
                               cursor: running || stats.toRun === 0 ? 'not-allowed' : 'pointer' }}>
                {running ? `⏳ ${progress || 'Génération…'}` : `🍃 Générer ${stats.toRun}`}
              </button>
              <button onClick={downloadZip} disabled={zipping || stats.done === 0}
                      style={{ ...btn(zipping || stats.done === 0 ? '#9CA3AF' : '#10B981'),
                               cursor: zipping || stats.done === 0 ? 'not-allowed' : 'pointer' }}>
                {zipping ? '⏳ ZIP…' : `📦 ZIP (${stats.done})`}
              </button>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 10 }}>
            {states.map(s => {
              const t = s.task
              return (
                <div key={t.id} style={{
                  border: '1px solid #E5E7EB', borderRadius: 8, padding: 10,
                  background: s.enabled ? '#fff' : '#F9FAFB',
                  opacity: s.enabled ? 1 : 0.55,
                  gridColumn: s.open ? '1 / -1' : undefined,
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                    <input type="checkbox" checked={s.enabled}
                           onChange={() => toggleTask(t.id)}
                           style={{ width: 14, height: 14, cursor: 'pointer' }} />
                    {s.status === 'pending' && <span style={pill('#9CA3AF')}>•</span>}
                    {s.status === 'running' && <span style={pill('#F59E0B')}>⏳</span>}
                    {s.status === 'done'    && <span style={pill('#3B82F6')}>✓</span>}
                    {s.status === 'saved'   && <span style={pill('#10B981')}>💾</span>}
                    {s.status === 'error'   && <span style={pill('#EF4444')}>✕</span>}
                    <span style={{ fontSize: 12, fontWeight: 700, color: '#0D4A5C' }}>
                      #{t.id} · {t.sku}
                    </span>
                  </div>

                  {/* Indicateurs de ce qui est présent */}
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 6 }}>
                    <span style={pill('#0D4A5C')}>{t.productFiles.length} prod</span>
                    {t.referenceFiles.length > 0 && <span style={pill('#7C3AED')}>{t.referenceFiles.length} ref</span>}
                    {t.decorsFile    && <span style={pill('#059669')}>decor</span>}
                    {t.modelBodyFile && <span style={pill('#DC2626')}>model</span>}
                    {t.description   && <span style={pill('#F59E0B')}>desc</span>}
                  </div>

                  {t.description && (
                    <div style={{ fontSize: 10, color: '#92400E', background: '#FEF3C7',
                                  padding: '2px 6px', borderRadius: 4, marginBottom: 6 }}>
                      📝 {t.description.slice(0, 80)}
                    </div>
                  )}

                  {/* Preview mini : 1ère reference + result */}
                  <div style={{ display: 'flex', gap: 4, maxWidth: s.open ? 480 : undefined }}>
                    {t.referenceFiles[0] && (
                      <div style={{ flex: 1, aspectRatio: '3/4', background: '#F3F4F6', borderRadius: 4, overflow: 'hidden', position: 'relative' }}>
                        <img src={previewOf(t.referenceFiles[0])} alt="ref"
                             style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                        {t.referenceFiles.length > 1 && (
                          <span style={{ position: 'absolute', top: 2, right: 2, background: 'rgba(124,58,237,0.9)',
                                         color: '#fff', fontSize: 9, fontWeight: 700, padding: '1px 4px', borderRadius: 3 }}>
                            +{t.referenceFiles.length - 1}
                          </span>
                        )}
                      </div>
                    )}
                    <div style={{ flex: 1, aspectRatio: '3/4', background: '#fff',
                                  border: '1px solid #E5E7EB', borderRadius: 4, overflow: 'hidden',
                                  display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      {s.imageUrl
                        ? <a href={s.imageUrl} target="_blank" rel="noreferrer" style={{ display: 'block', width: '100%', height: '100%' }}>
                            <img src={s.imageUrl} alt="out" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                          </a>
                        : <span style={{ fontSize: 10, color: '#9CA3AF' }}>
                            {s.status === 'running' ? '⏳' : s.status === 'error' ? '✕' : '–'}
                          </span>}
                    </div>
                  </div>

                  {s.error && (
                    <div style={{ fontSize: 10, color: '#EF4444', marginTop: 4 }} title={s.error}>
                      {s.open ? s.error : s.error.slice(0, 60)}
                    </div>
                  )}
                  {t.warnings.length > 0 && (
                    <div style={{ fontSize: 10, color: '#92400E', marginTop: 4 }}>
                      ⚠ {t.warnings[0]}
                    </div>
                  )}
                  {renderPrompt(s)}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {error && (
        <div style={{ ...card, background: '#FEF2F2', color: '#991B1B' }}>
          ❌ {error}
        </div>
      )}
    </div>
  )
}
