'use client'
/**
 * Onglet 💄 L'ORÉAL — retouche de post-prod en série.
 *
 * Entrées : un Excel (colonne « Num photo » + « Remarques ») et le dossier des photos à retoucher.
 * Chaque ligne avec une remarque → la photo dont le nom finit par « Num photo » (ex. _020 → Rambouillet_020.jpg)
 * est envoyée au moteur choisi dans le bandeau (ChatGPT, Gemini 3 ou Gemini Pro) avec la remarque. Lignes surlignées en jaune = déjà faites (décochées).
 *
 * Variante Ki ET LA : « Num photo » = nom complet du fichier (ex. Look_05_…_01.jpg), dossiers lus en profondeur ;
 * lignes « VALIDÉ PAR LE CLIENT – NE PAS RETOUCHER » décochées ; images collées dans l'Excel (colonne Référence) jointes
 * à la ligne ; dossier de packshots optionnel (sous-dossier dont le nom commence la photo → packshots joints) ;
 * « attendre la validation du gabarit … (fichier) » : la ligne attend que ce visuel soit validé, puis le reçoit en référence.
 *
 * ZIP de corrections (revues client de app.miraggia.com) : Excel, visuels, packshots et pièces jointes lus en une fois.
 *
 * Format de sortie = format d'entrée, au pixel près : l'image est complétée (bords flous) jusqu'au
 * ratio Gemini le plus proche, puis la sortie est recadrée sur la zone d'origine et remise aux dimensions d'origine.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ENGINE_LABELS, getCurrentEngine, getCurrentQuality, subscribeCurrentEngine, type ImageEngine } from '@/lib/imageProviderClient'
import { upload } from '@vercel/blob/client'
import { openCorrectionZip } from '@/lib/correctionZip'
import { readXlsx, readXlsxImages, isYellow } from '@/lib/xlsxRead'

type Status = 'pending' | 'running' | 'done' | 'error'
type Box = { x: number; y: number; w: number; h: number } // zone de la photo dans l'image envoyée (fractions)
type Item = {
  num: string
  sheet: string          // onglet Excel (ex. Brisbane) : départage les numéros présents dans plusieurs dossiers
  remark: string
  yellow: boolean
  excluded?: string      // retiré par une note de l'Excel (« On enlève les 4519 et D6093 »)
  fileName?: string      // clé « dossier/nom » dans filesRef
  enabled: boolean
  status: Status
  imageUrl?: string      // version affichée
  engine?: ImageEngine   // moteur de la retouche en cours
  made?: Record<string, string> // version (URL) → moteur et résolution (ex. « Gemini 3 · 2K »)
  versions: string[]
  refs: File[]           // images de référence ajoutées à la main (ex. personne à ajouter)
  xlsRefs: Blob[]        // images collées dans l'Excel sur la ligne (colonne Référence : photos du produit réel)
  gabarit?: string       // « attendre la validation du gabarit … (fichier) » : Num photo du visuel gabarit
  validated?: string     // URL de la version validée, quand ce visuel sert de gabarit
  error?: string
  saved?: boolean
  showPrompt?: boolean
}

const GEMINI_RATIOS: [string, number][] = [['1:1', 1], ['2:3', 2 / 3], ['3:2', 3 / 2], ['3:4', 3 / 4], ['4:3', 4 / 3], ['4:5', 4 / 5], ['5:4', 5 / 4], ['9:16', 9 / 16], ['16:9', 16 / 9], ['21:9', 21 / 9]]
const PRICE: Record<string, number> = { '1K': 0.134, '2K': 0.134, '4K': 0.24 } // Gemini Pro
const RESOLUTIONS = ['1K', '2K', '4K'] as const
type Resolution = typeof RESOLUTIONS[number]
const RES_KEY = 'loreal-resolutions' // résolution mémorisée pour chaque moteur
const DEFAULT_RES: Record<ImageEngine, Resolution> = { openai: '4K', nb3: '2K', pro: '4K' }
const MAX_PACKSHOTS = 8
const MAX_REFS = 13 // 14 images au total avec la photo : les pièces jointes du client passent avant les packshots
const stemOf = (n: string) => n.replace(/\.[^.]+$/, '')
/** Même écriture des accents (un « é » peut être codé en 1 ou 2 caractères, ex. fichiers venant d'un Mac), minuscules, espaces unifiés. */
const nfc = (x: string) => x.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim()
/** Comparaison sans tenir compte des accents : « détail » = « detail ». */
const norm = (x: string) => nfc(x).normalize('NFD').replace(/[̀-ͯ]/g, '')
/** Nom sans accent ni caractère spécial, pour le stockage en ligne. */
const asciiName = (x: string) => norm(x).replace(/[^a-z0-9._-]+/g, '_')
/** Ligne validée par le client : rien à faire. Seule la 1re ligne compte (« prendre KD4GNP-1 (validé par le client) comme modèle » n'en est pas une). */
const isValidatedRow = (remark: string) => { const first = remark.trim().split('\n')[0]; return /ne\s+pas\s+retoucher/i.test(first) || /^\W*valid[ée]/i.test(first) }
const escRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** « attendre la validation du gabarit WA2SUN (Look_14_….jpg) » → Look_14_….jpg */
const gabaritOf = (remark: string) => remark.match(/gabarit[^()\n]*\(([^)\n]+?\.(?:jpe?g|png|webp))\)/i)?.[1]?.trim()
type Ref = { src: File | Blob | string; label: string }
const MAX_SIDE = 4096

export function buildLorealPrompt(remark: string, refs: number | string[] = 0) {
  const labels = typeof refs === 'number' ? Array.from({ length: refs }, () => '') : refs
  const nRefs = labels.length
  const lines = [
    `En gardant la colorimétrie de l'image, sa lumière, son contraste, son cadrage, sa composition, sa perspective, sa netteté et son grain strictement identiques, applique uniquement la retouche suivante : ${remark.trim().replace(/\s*\.$/, '')}.`,
    "Ne modifie rien d'autre : mêmes personnes (visages, expressions, peau, cheveux, vêtements), mêmes objets, même décor. Les zones retouchées sont reconstruites de façon réaliste et invisible, dans la continuité des matières autour (métal, sol, murs, peinture).",
    "C'est une retouche photo professionnelle : la photo doit rester une vraie photographie, pas une image régénérée.",
  ]
  if (nRefs > 0 && labels.some(Boolean)) {
    lines.push("L'image 1 est la photo à retoucher. Les autres images sont des références :")
    labels.forEach((l, i) => lines.push(`- Image ${i + 2} : ${l || 'référence pour la retouche demandée'}.`))
    lines.push("N'en reprends que ce qui est demandé (forme, couleurs, matières, détails du produit), intégré à la lumière, à la perspective et à la colorimétrie de l'image 1. Ne copie jamais leur fond, leur cadrage ni leur éclairage.")
  } else if (nRefs > 0) lines.push(`L'image 1 est la photo à retoucher. ${nRefs > 1 ? `Les images 2 à ${nRefs + 1} sont des références` : "L'image 2 est une référence"} pour la retouche demandée (par exemple la personne à ajouter) : n'en reprends que ce qui est demandé, intégré à la lumière et à la colorimétrie de l'image 1.`)
  return lines.join('\n')
}

const baseName = (k: string) => k.slice(k.lastIndexOf('/') + 1)

const closestRatio = (r: number) => GEMINI_RATIOS.reduce((b, x) => (Math.abs(Math.log(r / x[1])) < Math.abs(Math.log(r / b[1])) ? x : b))

const toBlob = (c: HTMLCanvasElement, q = 0.95) => new Promise<Blob>((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('encodage JPEG impossible'))), 'image/jpeg', q))

/** Prépare l'image envoyée : ≤ 4096 px, complétée au ratio Gemini le plus proche si besoin. */
async function prepareInput(file: File) {
  const bmp = await createImageBitmap(file)
  const W = bmp.width, H = bmp.height
  const [ratio, R] = closestRatio(W / H)
  let CW = W, CH = H
  if (Math.abs(Math.log((W / H) / R)) > 0.005) { if (W / H < R) CW = H * R; else CH = W / R }
  const s = Math.min(1, MAX_SIDE / Math.max(CW, CH))
  const c = document.createElement('canvas')
  c.width = Math.round(CW * s); c.height = Math.round(CH * s)
  const ctx = c.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height) // PNG transparents : fond blanc, pas noir
  const box: Box = { x: (CW - W) / 2 / CW, y: (CH - H) / 2 / CH, w: W / CW, h: H / CH }
  if (CW !== W || CH !== H) { // bords : la photo étirée et floutée
    ctx.filter = 'blur(40px)'; ctx.drawImage(bmp, 0, 0, c.width, c.height); ctx.filter = 'none'
  }
  ctx.drawImage(bmp, box.x * c.width, box.y * c.height, box.w * c.width, box.h * c.height)
  bmp.close()
  return { blob: await toBlob(c), ratio, box, W, H }
}

/** Sortie Gemini → zone d'origine recadrée, aux dimensions exactes de la photo d'entrée. */
async function finalizeOutput(url: string, box: Box, W: number, H: number) {
  const bmp = await createImageBitmap(await fetch(url).then(r => r.blob()))
  const c = document.createElement('canvas')
  c.width = W; c.height = H
  const ctx = c.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bmp, box.x * bmp.width, box.y * bmp.height, box.w * bmp.width, box.h * bmp.height, 0, 0, W, H)
  bmp.close()
  return toBlob(c)
}

function Thumb({ file }: { file: File }) {
  const [url, setUrl] = useState('')
  useEffect(() => { const u = URL.createObjectURL(file); setUrl(u); return () => URL.revokeObjectURL(u) }, [file])
  return url ? <img src={url} alt="" loading="lazy" decoding="async" style={{ width: '100%', borderRadius: 6, background: '#F3F4F6' }} /> : <div style={{ aspectRatio: '4/3', background: '#F3F4F6', borderRadius: 6 }} />
}

export default function LorealTab() {
  const [xlsName, setXlsName] = useState('')
  const [rowsInfo, setRowsInfo] = useState('')
  const [items, setItems] = useState<Item[]>([])
  const itemsRef = useRef<Item[]>([])
  const filesRef = useRef(new Map<string, File>())   // « dossier/nom » → File (plusieurs dossiers possibles)
  const dirsRef = useRef<any[]>([])
  const [dirIn, setDirIn] = useState('')
  const dirInRef = useRef<any>(null)
  const dirOutRef = useRef<any>(null)
  const [dirOut, setDirOut] = useState('')
  // Moteur choisi dans le bandeau du haut : ChatGPT, Gemini 3 ou Gemini Pro
  const engine = useSyncExternalStore<ImageEngine>(subscribeCurrentEngine, getCurrentEngine, () => 'pro')
  const engineName = ENGINE_LABELS[engine].name
  const [resolutions, setResolutions] = useState(DEFAULT_RES)
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(RES_KEY) ?? '{}') ?? {}
      setResolutions(prev => Object.fromEntries(Object.entries(prev).map(([e, r]) => [e, RESOLUTIONS.includes(saved[e]) ? saved[e] : r])) as Record<ImageEngine, Resolution>)
    } catch { /* stockage indisponible */ }
  }, [])
  const quality = resolutions[engine]
  const setQuality = (r: Resolution) => {
    const next = { ...resolutions, [engine]: r }
    setResolutions(next)
    try { localStorage.setItem(RES_KEY, JSON.stringify(next)) } catch { /* stockage indisponible */ }
  }
  const [runLabel, setRunLabel] = useState('') // moteur et résolution de la série en cours
  const packRef = useRef(new Map<string, File[]>())   // nom de sous-dossier (minuscules) → packshots
  const [packInfo, setPackInfo] = useState('')
  const joinRef = useRef(new Map<string, File[]>())   // ZIP : nom du visuel → pièces jointes du client
  const [zipInfo, setZipInfo] = useState('')
  const [zipBusy, setZipBusy] = useState(false)
  const [over, setOver] = useState(false)
  const [concurrency, setConcurrency] = useState(2)
  const [running, setRunning] = useState(false)
  const stopRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [, force] = useState(0)
  const [sheetFilter, setSheetFilter] = useState('')
  const meta = useRef(new Map<number, Promise<{ url: string; ratio: string; box: Box; W: number; H: number }>>())

  const update = (idx: number, patch: Partial<Item>) => setItems(prev => {
    const next = [...prev]; next[idx] = { ...next[idx], ...patch }; itemsRef.current = next; return next
  })
  const setList = (list: Item[]) => { itemsRef.current = list; setItems(list) }

  /** Associe chaque ligne à son fichier : nom (sans extension) qui finit par « Num photo » (sans chiffre juste avant).
   *  Si plusieurs dossiers ont le même numéro (ex. D6001), on prend le fichier dont le nom contient l'onglet Excel (Brisbane…). */
  const match = (list: Item[]) => {
    const keys = [...filesRef.current.keys()]
    const sheetNames = [...new Set(list.map(i => norm(i.sheet)))]
    return list.map(it => {
      const num = norm(it.num)
      // « Num photo » = nom complet du fichier (avec ou sans extension) → correspondance exacte d'abord
      // (accents identiques en priorité, puis sans tenir compte des accents)
      const raw = nfc(it.num)
      const noExt = (x: string) => x.replace(/\.(jpe?g|png|webp|tiff?|psd|heic)$/, '') // « 2.1 » n'a pas d'extension
      const tests: ((b: string) => boolean)[] = [
        b => nfc(b) === raw, b => nfc(stemOf(b)) === raw || nfc(stemOf(b)) === noExt(raw),
        b => norm(b) === num, b => norm(stemOf(b)) === num || norm(stemOf(b)) === noExt(num),
      ]
      for (const t of tests) {
        const fileName = keys.find(k => t(baseName(k)))
        if (fileName) return { ...it, fileName }
      }
      const hits = keys.filter(k => {
        const stem = norm(stemOf(baseName(k)))
        return stem.endsWith(num) && !(/\d/.test(num[0]) && /\d/.test(stem[stem.length - num.length - 1] ?? ''))
      })
      const sheet = norm(it.sheet)
      const others = sheetNames.filter(n => n !== sheet)
      const ok = hits.filter(k => { const b = norm(baseName(k)); return b.includes(sheet) || !others.some(o => b.includes(o)) })
      const fileName = ok.find(k => norm(baseName(k)).includes(sheet)) ?? ok[0]
      return { ...it, fileName, enabled: it.enabled && (!keys.length || !!fileName) }
    })
  }

  /* ----------- Excel ----------- */
  const handleXlsx = async (f?: File) => {
    if (!f) return
    setError(null); setXlsName(f.name); meta.current = new Map()
    try {
      const [sheets, images] = await Promise.all([readXlsx(f), readXlsxImages(f).catch(() => [])])
      let total = 0, noRemark = 0
      const list: Item[] = []
      const perSheet: string[] = []
      for (const sheet of sheets) {
        const header = sheet.rows.findIndex(r => r.some(c => /num\s*photo/i.test(c.value)))
        if (header < 0) continue
        const h = sheet.rows[header]
        const ci = h.findIndex(c => /num\s*photo/i.test(c.value))
        const ri = h.findIndex(c => /remarque/i.test(c.value))
        if (ri < 0) continue
        const rowsData = sheet.rows
        // Notes hors tableau du type « On enlève les 4519 et D6093 » → ces numéros sont décochés
        const notes = sheet.rows.flatMap(r => r.filter((_, j) => j !== ci && j !== ri)).map(c => c.value).filter(v => /enl[eè]v|retir|supprim|pas [àa] faire/i.test(v) && !/remarque/i.test(v))
        const removed = new Set(notes.flatMap(v => v.match(/\b[A-Z]?\d{3,}\b/gi) ?? []).map(x => x.toLowerCase()))
        const noteFor = (num: string) => removed.has(num.toLowerCase().replace(/^_/, '')) ? notes.find(v => new RegExp(`\\b${num.replace(/^_/, '')}\\b`, 'i').test(v)) : undefined
        let n = 0
        for (const [k, r] of rowsData.slice(header + 1).entries()) {
          const rowIdx = header + 1 + k
          const num = r[ci]?.value ?? ''
          if (!num) continue
          total++
          const remark = r[ri]?.value ?? ''
          if (!remark) { noRemark++; continue }
          const yellow = isYellow(r[ci]?.fill) || isYellow(r[ri]?.fill)
          const excluded = isValidatedRow(remark) ? 'validé par le client – ne pas retoucher' : noteFor(num)
          const xlsRefs = images.filter(im => im.sheet === sheet.name && im.row === rowIdx && im.col !== ci).map(im => im.blob)
          list.push({ num, sheet: sheet.name, remark, yellow, excluded, enabled: !yellow && !excluded, status: 'pending', versions: [], refs: [], xlsRefs, gabarit: gabaritOf(remark) })
          n++
        }
        perSheet.push(`${sheet.name} : ${n}`)
      }
      if (!perSheet.length) throw new Error('Aucune feuille avec les colonnes « Num photo » et « Remarques ».')
      const y = list.filter(i => i.yellow).length, ex = list.filter(i => i.excluded).length
      const nImg = list.reduce((s, i) => s + i.xlsRefs.length, 0), nGab = list.filter(i => i.gabarit).length
      setRowsInfo(`${total} lignes · ${noRemark} sans remarque (ignorées) · ${list.length} à retoucher (${perSheet.join(', ')}) dont ${y} surlignées en jaune (déjà faites, décochées)${ex ? ` · ${ex} retirée(s) (validées par le client ou note de l'Excel)` : ''}${nImg ? ` · ${nImg} image(s) de référence lue(s) dans l'Excel` : ''}${nGab ? ` · ${nGab} ligne(s) qui attendent un gabarit` : ''}`)
      setList(match(list))
    } catch (e: any) { setError(`Excel : ${e?.message ?? e}`) }
  }

  /* ----------- ZIP complet (Excel + visuels + packshots + pièces jointes) ----------- */
  const handleZip = async (f?: File) => {
    if (!f || running || zipBusy || itemsRef.current.some(i => i.status === 'running')) return
    setZipBusy(true); setError(null)
    try {
      const z = await openCorrectionZip(f)
      if (!z.xlsx && !z.visuals.size) throw new Error('ni Excel ni image dedans.')
      // Le ZIP remplace tout ce qui était chargé
      const files = new Map<string, File>(), seen = new Set<string>()
      for (const [path, file] of z.visuals) {
        const n = nfc(baseName(path))
        if (!seen.has(n)) { seen.add(n); files.set(path, file) }
      }
      const byFolder = (m: Map<string, File[]>) => { const o = new Map<string, File[]>(); for (const [k, v] of m) o.set(norm(k), [...(o.get(norm(k)) ?? []), ...v]); return o }
      filesRef.current = files; dirsRef.current = []; dirInRef.current = null; meta.current = new Map()
      packRef.current = byFolder(z.packshots); joinRef.current = byFolder(z.attachments)
      setDirIn(files.size ? `${f.name} (${files.size})` : ''); setSheetFilter('')
      setPackInfo(z.packshots.size ? `Packshots du ZIP (${z.packshots.size} dossier${z.packshots.size > 1 ? 's' : ''})` : '')
      setList([]); setRowsInfo(''); setXlsName('')
      const count = (m: Map<string, File[]>) => [...m.values()].reduce((s, l) => s + l.length, 0)
      setZipInfo(`${files.size} visuel(s) · ${count(z.packshots)} packshot(s) · ${count(z.attachments)} pièce(s) jointe(s)${z.ignored.length ? ` · ⚠ ${z.ignored.length} fichier(s) non utilisé(s) : ${z.ignored.map(baseName).slice(0, 5).join(', ')}${z.ignored.length > 5 ? '…' : ''}` : ''}`)
      if (z.xlsx) await handleXlsx(z.xlsx)
      else setError("ZIP : pas d'Excel dedans, choisis-le avec le bouton 📊.")
    } catch (e: any) { setError(`ZIP : ${e?.message ?? e}`) } finally { setZipBusy(false) }
  }

  /* ----------- Dossiers ----------- */
  const pickIn = async () => {
    try {
      // @ts-ignore
      const h = await window.showDirectoryPicker({ mode: 'read' })
      for (const d of dirsRef.current) if (await d.isSameEntry(h)) return
      let n = 0
      // lecture en profondeur ; un même nom de fichier présent dans plusieurs sous-dossiers (ex. ALL + dossier du look) n'est gardé qu'une fois
      const seen = new Set([...filesRef.current.keys()].map(k => nfc(baseName(k))))
      const walk = async (d: any, path: string) => {
        for await (const [name, entry] of d.entries()) {
          if (entry.kind === 'directory') await walk(entry, `${path}/${name}`)
          else if (/\.(jpe?g|png|webp)$/i.test(name) && !seen.has(nfc(name))) { seen.add(nfc(name)); filesRef.current.set(`${path}/${name}`, await entry.getFile()); n++ }
        }
      }
      await walk(h, h.name)
      dirsRef.current = [...dirsRef.current, h]; dirInRef.current = h
      setDirIn(prev => `${prev ? prev + ' + ' : ''}${h.name} (${n})`); meta.current = new Map()
      setList(match(itemsRef.current.map(i => ({ ...i, enabled: !i.yellow && !i.excluded }))))
    } catch (e: any) { if (e?.name !== 'AbortError') setError(`Dossier : ${e?.message ?? e}`) }
  }
  const clearIn = () => {
    filesRef.current = new Map(); dirsRef.current = []; dirInRef.current = null; setDirIn(''); meta.current = new Map()
    if (zipInfo) { packRef.current = new Map(); joinRef.current = new Map(); setPackInfo(''); setZipInfo('') }
    setList(itemsRef.current.map(i => ({ ...i, fileName: undefined, enabled: !i.yellow && !i.excluded })))
  }
  /** Dossier de packshots : chaque sous-dossier (ex. Look_05_WA2SUNINTENSEBLUE_Augustin, KD4GNP) → ses images. */
  const pickPack = async () => {
    try {
      // @ts-ignore
      const h = await window.showDirectoryPicker({ mode: 'read' })
      const map = new Map<string, File[]>()
      const walk = async (d: any) => {
        const files: File[] = []
        for await (const [name, entry] of d.entries()) {
          if (entry.kind === 'directory') await walk(entry)
          else if (/\.(jpe?g|png|webp)$/i.test(name) && !name.startsWith('.')) files.push(await entry.getFile())
        }
        if (files.length && d !== h) map.set(norm(String(d.name)), [...(map.get(norm(String(d.name))) ?? []), ...files].sort((a, b) => a.name.localeCompare(b.name, 'fr', { numeric: true })))
      }
      await walk(h)
      packRef.current = map
      setPackInfo(`${h.name} (${map.size} dossier${map.size > 1 ? 's' : ''})`); force(x => x + 1)
    } catch (e: any) { if (e?.name !== 'AbortError') setError(`Packshots : ${e?.message ?? e}`) }
  }
  /** Images de la photo : sous-dossier dont le nom commence le nom de la photo (le plus long l'emporte). */
  const folderFor = (map: Map<string, File[]>, it: Item): File[] => {
    if (!it.fileName) return []
    const stem = norm(stemOf(baseName(it.fileName)))
    const key = [...map.keys()].filter(k => stem.startsWith(k) && (stem.length === k.length || /[^a-z0-9]/.test(stem[k.length]))).sort((a, b) => b.length - a.length)[0]
    return key ? map.get(key)! : []
  }
  const joinedFor = (it: Item) => folderFor(joinRef.current, it).slice(0, MAX_REFS)
  const packshotsFor = (it: Item) => folderFor(packRef.current, it).slice(0, Math.min(MAX_PACKSHOTS, MAX_REFS - joinedFor(it).length))
  /** Images collées dans l'Excel : inutiles si le ZIP fournit les pièces jointes (ce sont les mêmes, en petit). */
  const xlsRefsFor = (it: Item) => joinedFor(it).length ? [] : it.xlsRefs
  const templateOf = (it: Item) => it.gabarit ? itemsRef.current.find(x => norm(x.num) === norm(it.gabarit!) || norm(stemOf(x.num)) === norm(stemOf(it.gabarit!))) : undefined
  /** Toutes les références d'une ligne, dans l'ordre d'envoi, avec leur description pour le prompt. */
  const refsFor = (it: Item): Ref[] => {
    const tpl = templateOf(it)
    return [
      ...packshotsFor(it).map(f => ({ src: f, label: `packshot du produit (photo client « ${f.name} ») : référence pour la forme, les couleurs et les détails exacts du produit` })),
      ...joinedFor(it).map(f => ({ src: f, label: `image de référence jointe par le client à sa demande (« ${f.name.replace(/^\d+_/, '')} ») : référence pour la forme et les détails demandés dans la retouche` })),
      ...xlsRefsFor(it).map(b => ({ src: b, label: 'photo du produit réel (fournie dans le brief de retouche) : référence de construction et de détails' })),
      ...modelsFor(it),
      ...(tpl?.validated ? [{ src: tpl.validated, label: `gabarit validé (${tpl.num}, déjà retouché) : reproduis EXACTEMENT la même forme d'accessoire que sur ce gabarit (proportions, épaisseurs, taille relative au visage), dans le coloris de l'image 1` }] : []),
      ...it.refs.map(f => ({ src: f, label: '' })),
    ]
  }
  /** Autres visuels cités par leur nom dans la consigne (ex. « prendre le visuel KD4GNP-1 comme modèle »), hors gabarit. */
  const modelsFor = (it: Item): Ref[] => {
    const tpl = templateOf(it)
    return itemsRef.current.filter(x => x !== it && x !== tpl && new RegExp(`(?<![A-Za-z0-9])${escRe(norm(stemOf(x.num)))}(?![A-Za-z0-9])`, 'i').test(norm(it.remark))).flatMap(x => {
      const src = x.validated ?? x.imageUrl ?? (x.fileName ? filesRef.current.get(x.fileName) : undefined)
      return src ? [{ src, label: `visuel modèle cité dans la consigne (« ${stemOf(x.num)} »${x.excluded ? ', validé par le client' : ''}) : reprends-en ce que la consigne demande (forme, volume, silhouette), sans copier le reste` }] : []
    })
  }
  const waiting = (it: Item) => { const t = templateOf(it); return !!t && !t.validated }

  const pickOut = async () => {
    try {
      // @ts-ignore
      const h = await window.showDirectoryPicker({ mode: 'readwrite' })
      let same = false
      for (const d of dirsRef.current) if (await d.isSameEntry(h)) same = true
      if (same) { setError('Choisis un dossier de sortie différent du dossier des originaux (les fichiers gardent le même nom).'); return }
      dirOutRef.current = h; setDirOut(h.name); setError(null)
    } catch (e: any) { if (e?.name !== 'AbortError') setError(`Dossier : ${e?.message ?? e}`) }
  }

  /* ----------- Préparation + upload (une fois par photo) ----------- */
  const prepared = (idx: number) => {
    let p = meta.current.get(idx)
    if (!p) {
      const it = itemsRef.current[idx]
      const file = it.fileName ? filesRef.current.get(it.fileName) : undefined
      if (!file) return Promise.reject(new Error('photo introuvable dans le dossier'))
      p = prepareInput(file).then(async x => {
        const b = await upload(`loreal-inputs/${Date.now()}-${asciiName(file.name)}`, x.blob, { access: 'public', handleUploadUrl: '/api/blob-upload', contentType: 'image/jpeg' })
        return { url: b.url, ratio: x.ratio, box: x.box, W: x.W, H: x.H }
      })
      meta.current.set(idx, p)
      p.catch(() => meta.current.delete(idx))
    }
    return p
  }

  const saveVersion = async (idx: number, url: string) => {
    const it = itemsRef.current[idx]
    const m = await prepared(idx)
    const blob = await finalizeOutput(url, m.box, m.W, m.H)
    const name = baseName(it.fileName!).replace(/\.[^.]+$/, '.jpg')
    if (dirOutRef.current) {
      const fh = await dirOutRef.current.getFileHandle(name, { create: true })
      const w = await fh.createWritable(); await w.write(blob); await w.close()
      update(idx, { saved: true })
    } else {
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 3000)
    }
  }

  const uploads = useRef(new WeakMap<Blob, Promise<string>>())
  const uploadRef = (src: File | Blob | string) => {
    if (typeof src === 'string') return Promise.resolve(src)
    let p = uploads.current.get(src)
    if (!p) {
      const name = src instanceof File ? src.name : 'ref.jpg'
      p = upload(`loreal-refs/${Date.now()}-${asciiName(name)}`, src, { access: 'public', handleUploadUrl: '/api/blob-upload', contentType: src.type || 'image/jpeg' }).then(b => b.url)
      p.catch(() => uploads.current.delete(src)); uploads.current.set(src, p)
    }
    return p
  }

  /* ----------- Génération ----------- */
  /** Moteur et qualité ChatGPT fixés au lancement : changer le bandeau ne modifie pas une série déjà partie. */
  const generateOne = async (idx: number, eng: ImageEngine = engine, res: Resolution = quality, gptQuality = getCurrentQuality()) => {
    const it = itemsRef.current[idx]
    if (!it?.fileName) return update(idx, { status: 'error', error: 'photo introuvable dans le dossier' })
    update(idx, { status: 'running', error: undefined, engine: eng })
    try {
      const m = await prepared(idx)
      const refs = refsFor(it)
      const refUrls = [m.url, ...(await Promise.all(refs.map(r => uploadRef(r.src))))]
      const resp = await fetch('/api/studio/free', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-image-engine': eng, 'x-openai-quality': gptQuality },
        body: JSON.stringify({ prompt: buildLorealPrompt(it.remark, refs.map(r => r.label)), refUrls, ratio: m.ratio, quality: res, model: eng === 'openai' ? undefined : eng }),
      })
      const text = await resp.text()
      let json: any
      try { json = JSON.parse(text) } catch { throw new Error(`HTTP ${resp.status} : ${text.replace(/<[^>]+>/g, ' ').trim().slice(0, 160)}`) }
      if (!resp.ok || !json.imageUrl) throw new Error(json.error || `HTTP ${resp.status}`)
      const versions = [...(itemsRef.current[idx]?.versions ?? []), json.imageUrl]
      update(idx, { status: 'done', imageUrl: json.imageUrl, versions, made: { ...itemsRef.current[idx]?.made, [json.imageUrl]: `${ENGINE_LABELS[eng].name} · ${res}` }, saved: false })
      if (dirOutRef.current) await saveVersion(idx, json.imageUrl)
    } catch (e: any) {
      update(idx, { status: 'error', error: e?.message ?? String(e) })
    }
  }

  const runAll = async () => {
    const queue = itemsRef.current.map((it, i) => ({ it, i })).filter(x => x.it.enabled && x.it.fileName && x.it.status !== 'done' && !waiting(x.it) && (!sheetFilter || x.it.sheet === sheetFilter)).map(x => x.i)
    if (!queue.length) return
    const eng = engine, res = quality, gptQuality = getCurrentQuality()
    setRunning(true); setRunLabel(`${ENGINE_LABELS[eng].name} · ${res}`); stopRef.current = false
    const worker = async () => { while (queue.length && !stopRef.current) await generateOne(queue.shift()!, eng, res, gptQuality) }
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker))
    setRunning(false)
  }

  const stats = useMemo(() => {
    const shown = items.filter(i => !sheetFilter || i.sheet === sheetFilter)
    const on = shown.filter(i => i.enabled && i.fileName)
    const todo = on.filter(i => i.status !== 'done' && !waiting(i))
    const wait = on.filter(i => i.status !== 'done' && waiting(i)).length
    const miss = new Map<string, number>()
    for (const i of items) if (!i.yellow && !i.excluded && !i.fileName) miss.set(i.sheet, (miss.get(i.sheet) ?? 0) + 1)
    const total = new Map<string, number>()
    for (const i of items) if (!i.yellow && !i.excluded) total.set(i.sheet, (total.get(i.sheet) ?? 0) + 1)
    const missing = [...total].map(([sh, t]) => {
      const n = miss.get(sh) ?? 0
      return n === 0 ? `✓ ${sh} : ${t}/${t} photos trouvées` : n === t ? `${sh} : aucune photo trouvée (dossier pas ajouté — ignoré)` : `${sh} : ${t - n}/${t} photos trouvées, ${n} introuvable(s)`
    })
    return { on: on.length, done: shown.filter(i => i.status === 'done').length, todo: todo.length, wait, missing }
  }, [items, sheetFilter])
  const sheetList = useMemo(() => [...new Set(items.map(i => i.sheet))], [items])

  const setAll = (v: boolean) => setList(itemsRef.current.map(i => (sheetFilter && i.sheet !== sheetFilter) ? i : ({ ...i, enabled: v && !!i.fileName && !i.yellow && !i.excluded })))

  /* ----------- Rendu ----------- */
  const box: React.CSSProperties = { background: '#fff', borderRadius: 12, padding: 16, marginBottom: 16, border: '1px solid rgba(13,74,92,0.1)' }
  const inp: React.CSSProperties = { padding: '6px 8px', borderRadius: 6, border: '1px solid #D1D5DB', fontSize: 13 }
  const btn = (bg: string): React.CSSProperties => ({ background: bg, color: '#fff', border: 'none', borderRadius: 8, padding: '8px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' })
  const small: React.CSSProperties = { ...inp, cursor: 'pointer', background: '#fff', fontSize: 11 }

  return (
    <div style={{ maxWidth: 1200 }}>
      <h2 style={{ margin: '0 0 4px', color: '#0D4A5C' }}>📊 Correction via Excel</h2>
      <p style={{ fontSize: 13, color: '#6B7280', margin: '0 0 16px' }}>
        Retouche en série : chaque ligne de l&apos;Excel (toutes les feuilles) avec une <strong>Remarque</strong> → la photo dont le nom finit par le <strong>Num photo</strong> (ex. <code>_020</code> → <code>Rambouillet_020.jpg</code>) est retouchée selon la remarque, par le moteur choisi dans le bandeau du haut (<strong>ChatGPT, Gemini 3 ou Gemini Pro</strong>). Plusieurs dossiers possibles ; chaque ligne ne prend que des fichiers de sa feuille (un fichier qui contient « Melbourne » ne sert jamais à une ligne de la feuille Brisbane). Le filtre « Feuille » limite l'affichage et la génération à une ville.
        Les lignes <span style={{ background: '#FEF08A', padding: '0 3px' }}>surlignées en jaune</span> sont déjà faites : décochées.
        Le Num photo peut aussi être le <strong>nom complet du fichier</strong> (dossiers lus en profondeur). Les lignes « validé par le client – ne pas retoucher » sont décochées, les images collées dans l&apos;Excel et les packshots (bouton 📦) sont joints en référence, et une ligne qui « attend la validation du gabarit » part une fois ce gabarit validé (bouton ✓ sur sa carte).
        Sortie : même nom, <strong>mêmes dimensions au pixel près</strong>, JPEG. Gemini Pro : ≈ {PRICE['4K']} $ par photo en 4K, {PRICE['2K']} $ en 1K ou 2K.
      </p>

      <div onDragOver={e => { e.preventDefault(); setOver(true) }} onDragLeave={() => setOver(false)}
           onDrop={e => {
             e.preventDefault(); setOver(false)
             if (running || zipBusy) return
             const fs = Array.from(e.dataTransfer.files), z = fs.find(f => /\.zip$/i.test(f.name)), x = fs.find(f => /\.xlsx$/i.test(f.name))
             if (z) handleZip(z); else if (x) handleXlsx(x)
             else setError('Glisse ici un ZIP ou un Excel. Pour un dossier, utilise le bouton 🗂.')
           }}
           style={{ ...box, display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', ...(over ? { background: '#E8F2F5', outline: '2px dashed #0D4A5C' } : {}) }}>
        <label title="Excel, visuels, packshots et pièces jointes d'un coup : le ZIP de corrections des revues client, sans le décompresser. Remplace ce qui est chargé." style={{ ...btn('#166534'), display: 'inline-block', opacity: running || zipBusy ? 0.5 : 1 }}>
          🗜 {zipBusy ? 'Lecture du ZIP…' : zipInfo ? 'Changer de ZIP' : 'ZIP complet'}
          <input type="file" accept=".zip" disabled={running || zipBusy} style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; handleZip(f) }} />
        </label>
        <span style={{ fontSize: 12, color: '#6B7280' }}>{zipInfo ? '' : 'à choisir ou glisser ici, ou bien séparément :'}</span>
        <label style={{ ...btn('#0D4A5C'), display: 'inline-block' }}>
          📊 {xlsName || "Choisir l'Excel"}
          <input type="file" accept=".xlsx" style={{ display: 'none' }} onChange={e => handleXlsx(e.target.files?.[0])} />
        </label>
        <button onClick={pickIn} style={btn('#0D4A5C')} disabled={running}>🗂 {dirIn ? '+ Ajouter un dossier' : 'Dossier(s) des photos à retoucher'}</button>
        {dirIn && <span style={{ fontSize: 12, color: '#374151' }}>{dirIn} <button onClick={clearIn} disabled={running} style={{ ...inp, fontSize: 11, cursor: 'pointer', background: '#fff', padding: '2px 6px' }}>✕</button></span>}
        <button onClick={pickPack} style={btn('#6B7A8A')} disabled={running} title="Optionnel : dossier des packshots client, un sous-dossier par look (ex. Look_05_…) ou par produit (ex. KD4GNP). Ils sont joints automatiquement en référence.">📦 {packInfo || 'Packshots (références)'}</button>
        <button onClick={pickOut} style={btn('#6B7A8A')} disabled={running}>📁 {dirOut || 'Dossier de sortie'}</button>
        {zipInfo && <div style={{ width: '100%', fontSize: 12, color: '#374151' }}>🗜 {zipInfo}</div>}
        {rowsInfo && <div style={{ width: '100%', fontSize: 12, color: '#374151' }}>✓ {rowsInfo}{stats.missing.length > 0 && dirIn && <div style={{ marginTop: 4 }}>{stats.missing.map(m => <div key={m} style={{ color: m.startsWith('✓') ? '#166534' : '#92400E' }}>{m}</div>)}</div>}</div>}
        {error && <div style={{ width: '100%', fontSize: 13, color: '#991B1B' }}>⚠ {error}</div>}
      </div>

      {items.length > 0 && (
        <div style={{ ...box, display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap', position: 'sticky', top: 0, zIndex: 2 }}>
          <div>
            <div style={{ fontSize: 11, color: '#6B7280', marginBottom: 4 }}>{running ? 'Série en cours avec' : 'Retouche via'}</div>
            <div title="Se choisit dans le bandeau du haut" style={{ ...inp, background: '#E8F2F5', color: '#0D4A5C', fontWeight: 600 }}>{running ? runLabel : engineName}</div>
          </div>
          <div>
            <div style={{ fontSize: 11, color: '#6B7280', marginBottom: 4 }}>Qualité de sortie {engineName}</div>
            <div style={{ display: 'flex', gap: 4 }}>
              {RESOLUTIONS.map(r => (
                <button key={r} onClick={() => setQuality(r)} disabled={running} aria-pressed={quality === r}
                        title={r === '1K' ? 'Essais rapides : agrandi aux dimensions de la photo, donc moins net' : r === '2K' ? 'Photos jusqu’à environ 2500 px' : 'Grandes photos (ex. 6000 px)'}
                        style={{ ...inp, fontWeight: 600, cursor: running ? 'default' : 'pointer', background: quality === r ? '#0D4A5C' : '#fff', color: quality === r ? '#fff' : '#374151', border: `1px solid ${quality === r ? '#0D4A5C' : '#D1D5DB'}` }}>{r}</button>
              ))}
            </div>
          </div>
          <div>
            <div style={{ fontSize: 11, color: '#6B7280', marginBottom: 4 }}>Parallèle</div>
            <select value={concurrency} onChange={e => setConcurrency(parseInt(e.target.value, 10))} style={inp} disabled={running}>
              {[1, 2, 3, 4].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </div>
          {sheetList.length > 1 && (
            <div>
              <div style={{ fontSize: 11, color: '#6B7280', marginBottom: 4 }}>Feuille</div>
              <select value={sheetFilter} onChange={e => setSheetFilter(e.target.value)} style={inp} disabled={running}>
                <option value="">Toutes</option>
                {sheetList.map(n => <option key={n} value={n}>{n}</option>)}
              </select>
            </div>
          )}
          <button onClick={() => setAll(true)} style={{ ...inp, cursor: 'pointer', background: '#fff' }} disabled={running}>Tout cocher (hors jaune)</button>
          <button onClick={() => setAll(false)} style={{ ...inp, cursor: 'pointer', background: '#fff' }} disabled={running}>Tout décocher</button>
          <div style={{ flex: 1 }} />
          <div style={{ fontSize: 12, color: '#374151', textAlign: 'right' }}>
            {stats.done}/{stats.on} faites · reste {stats.todo} {engine === 'openai' ? '· coût réel dans le bandeau' : `≈ ${(stats.todo * PRICE[quality]).toFixed(2)} $${engine === 'nb3' ? ' (au tarif Gemini Pro, indicatif)' : ''}`}
            {stats.wait > 0 && <><br /><span style={{ color: '#92400E' }}>{stats.wait} en attente d&apos;un gabarit validé</span></>}
            {!dirOut && <><br /><span style={{ color: '#92400E' }}>pas de dossier de sortie : téléchargement manuel</span></>}
          </div>
          {running
            ? <button onClick={() => { stopRef.current = true }} style={btn('#991B1B')}>■ Arrêter après les photos en cours</button>
            : <button onClick={runAll} style={btn('#0D4A5C')} disabled={!stats.todo || !dirIn}>▶ Retoucher {stats.todo} photo{stats.todo > 1 ? 's' : ''} via {engineName}</button>}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(380px, 1fr))', gap: 12 }}>
        {items.map((it, idx) => {
          if (sheetFilter && it.sheet !== sheetFilter) return null
          const file = it.fileName ? filesRef.current.get(it.fileName) : undefined
          return (
            <div key={`${it.num}-${idx}`} style={{ ...box, marginBottom: 0, opacity: it.enabled ? 1 : 0.55, background: it.yellow ? '#FEFCE8' : '#fff' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                <input type="checkbox" checked={it.enabled} disabled={running || !it.fileName} onChange={e => update(idx, { enabled: e.target.checked })} />
                <strong style={{ fontSize: 14, color: '#0D4A5C' }}>{it.num}</strong>
                {new Set(items.map(i => i.sheet)).size > 1 && <span style={{ fontSize: 10, background: '#E8F2F5', padding: '1px 5px', borderRadius: 4 }}>{it.sheet}</span>}
                <span style={{ fontSize: 11, color: '#6B7280' }}>{it.fileName ? baseName(it.fileName) : (dirIn ? '⚠ photo introuvable' : '')}</span>
                {it.yellow && <span style={{ fontSize: 10, background: '#FEF08A', padding: '1px 5px', borderRadius: 4 }}>déjà fait</span>}
                {it.excluded && <span title={it.excluded} style={{ fontSize: 10, background: '#FEE2E2', padding: '1px 5px', borderRadius: 4 }}>retiré (note Excel)</span>}
                <span style={{ marginLeft: 'auto', fontSize: 11, color: it.status === 'error' ? '#991B1B' : it.status === 'done' ? '#166534' : '#6B7280' }}>
                  {it.status === 'running' ? '⏳ en cours' : it.status === 'done' ? (it.saved ? '✓ enregistrée' : '✓') : it.status === 'error' ? '✗ erreur' : ''}
                </span>
              </div>
              <textarea value={it.remark} onChange={e => update(idx, { remark: e.target.value })} disabled={running} rows={2}
                        style={{ ...inp, width: '100%', fontSize: 12, resize: 'vertical', boxSizing: 'border-box' }} />
              {(() => {
                const pk = packshotsFor(it).length, pj = joinedFor(it).length, xl = xlsRefsFor(it).length, tpl = templateOf(it), md = modelsFor(it).length
                if (!pk && !pj && !xl && !it.gabarit && !md) return null
                return (
                  <div style={{ fontSize: 11, color: '#374151', marginTop: 4 }}>
                    Références jointes : {pk} packshot{pk > 1 ? 's' : ''}{pj ? ` · ${pj} pièce${pj > 1 ? 's' : ''} jointe${pj > 1 ? 's' : ''} du client` : ''}{xl ? ` · ${xl} photo(s) de l'Excel` : ''}{md ? ` · ${md} visuel(s) modèle cité(s)` : ''}
                    {it.gabarit && (tpl
                      ? tpl.validated ? <span style={{ color: '#166534' }}> · gabarit {tpl.num} ✓ validé (joint)</span>
                        : <span style={{ color: '#92400E' }}> · ⏸ attend la validation du gabarit {tpl.num}</span>
                      : <span style={{ color: '#92400E' }}> · gabarit {it.gabarit} absent de l&apos;Excel</span>)}
                  </div>
                )
              })()}
              {/photo|pj|personne/i.test(it.remark) && !it.refs.length && !it.xlsRefs.length && !joinedFor(it).length && !packshotsFor(it).length && <div style={{ fontSize: 10, color: '#92400E', marginTop: 2 }}>⚠ la remarque parle d&apos;une photo jointe : ajoute-la en référence ci-dessous</div>}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginTop: 6 }}>
                <div><div style={{ fontSize: 10, color: '#6B7280' }}>Avant</div>{file ? <Thumb file={file} /> : <div style={{ aspectRatio: '4/3', background: '#F3F4F6', borderRadius: 6 }} />}</div>
                <div>
                  <div style={{ fontSize: 10, color: '#6B7280' }}>Après{it.imageUrl && it.made?.[it.imageUrl] ? ` · ${it.made[it.imageUrl]}` : ''}</div>
                  <div style={{ position: 'relative' }}>
                  {it.imageUrl
                    ? <a href={it.imageUrl} target="_blank" rel="noreferrer"><img src={it.imageUrl} alt="" style={{ width: '100%', borderRadius: 6 }} /></a>
                    : <div style={{ aspectRatio: '4/3', background: '#F3F4F6', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, color: '#9CA3AF' }}>{it.status === 'running' ? '' : '—'}</div>}
                  {it.status === 'running' && (
                    <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: 8, borderRadius: 6, fontSize: 12, fontWeight: 600, color: '#0D4A5C', background: it.imageUrl ? 'rgba(255,255,255,0.8)' : 'transparent' }}>
                      ⏳ {ENGINE_LABELS[it.engine ?? engine].name} retouche…
                    </div>
                  )}
                  </div>
                </div>
              </div>
              {it.error && <div style={{ fontSize: 11, color: '#991B1B', marginTop: 4 }}>{it.error}</div>}
              <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <button onClick={() => generateOne(idx)} disabled={it.status === 'running' || !it.fileName} style={small} title={waiting(it) ? 'Le gabarit n\'est pas encore validé : la retouche partira sans lui' : `Retouche via ${engineName} en ${quality}`}>{it.versions.length ? '↻ Refaire' : waiting(it) ? '▶ Retoucher sans gabarit' : '▶ Retoucher'}</button>
                {it.imageUrl && itemsRef.current.some(x => templateOf(x) === it) && (
                  it.validated === it.imageUrl
                    ? <button onClick={() => update(idx, { validated: undefined })} style={{ ...small, background: '#DCFCE7' }} title="Annuler la validation du gabarit">✓ Gabarit validé</button>
                    : <button onClick={() => update(idx, { validated: it.imageUrl })} style={{ ...small, borderColor: '#166534', color: '#166534' }} title="Cette version sert de modèle aux lignes qui attendent ce gabarit">✓ Valider comme gabarit</button>
                )}
                {it.imageUrl && <button onClick={() => saveVersion(idx, it.imageUrl!).catch(e => update(idx, { error: e?.message ?? String(e) }))} style={small}>{dirOut ? '💾 Enregistrer cette version' : '⬇ Télécharger'}</button>}
                <label style={small}>
                  + Référence{it.refs.length ? ` (${it.refs.length})` : ''}
                  <input type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={e => { update(idx, { refs: [...it.refs, ...Array.from(e.target.files ?? [])] }); force(x => x + 1) }} />
                </label>
                {it.refs.length > 0 && <button onClick={() => update(idx, { refs: [] })} style={small}>✕ réf.</button>}
                <button onClick={() => update(idx, { showPrompt: !it.showPrompt })} style={small}>{it.showPrompt ? 'Masquer' : 'Voir'} le prompt</button>
              </div>
              {it.versions.length > 1 && (
                <div style={{ display: 'flex', gap: 4, marginTop: 6 }}>
                  {it.versions.map((v, i) => (
                    <img key={v} src={v} alt="" onClick={() => update(idx, { imageUrl: v, saved: false })} title={`Version ${i + 1}${it.made?.[v] ? ` · ${it.made[v]}` : ''}`}
                         style={{ width: 48, height: 36, objectFit: 'cover', borderRadius: 3, cursor: 'pointer', outline: v === it.imageUrl ? '2px solid #0D4A5C' : 'none' }} />
                  ))}
                </div>
              )}
              {it.showPrompt && <pre style={{ whiteSpace: 'pre-wrap', fontSize: 10, background: '#F9FAFB', padding: 8, borderRadius: 6, marginTop: 8 }}>{buildLorealPrompt(it.remark, refsFor(it).map(r => r.label))}</pre>}
            </div>
          )
        })}
      </div>
    </div>
  )
}
