'use client'
/**
 * Moteur de correction de logo Gemini, commun aux modes Unitaire et BATCH de l'onglet 🏷 Logo.
 * Pour un logo : Gemini le localise (ou on prend la zone dessinée), Gemini Pro Image le redessine sur un recadrage
 * carré 1024, puis seule la boîte du logo (élargie, bords adoucis) est recollée sur l'image.
 */
import { upload } from '@vercel/blob/client'

export const COST_PER_LOGO = 0.14

export const loadBitmap = (b: Blob) => createImageBitmap(b)
export const toBlob = (c: HTMLCanvasElement, type = 'image/jpeg', q = 0.92) =>
  new Promise<Blob>((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('Export canvas impossible'))), type, q))
export function canvasOf(w: number, h: number) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c }
export function scaled(src: CanvasImageSource & { width: number; height: number }, maxSide: number) {
  const s = Math.min(1, maxSide / Math.max(src.width, src.height))
  const c = canvasOf(Math.round(src.width * s), Math.round(src.height * s))
  c.getContext('2d')!.drawImage(src, 0, 0, c.width, c.height)
  return c
}
export function thumb(src: HTMLCanvasElement, x: number, y: number, w: number, h: number) {
  const s = Math.min(260 / w, 180 / h, 4)
  const c = canvasOf(Math.round(w * s), Math.round(h * s))
  c.getContext('2d')!.drawImage(src, x, y, w, h, 0, 0, c.width, c.height)
  return c.toDataURL('image/jpeg', 0.85)
}

const dataUrl = (b: Blob) => new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result as string); r.onerror = rej; r.readAsDataURL(b) })
/** Image ≤ 1,4 Mo : envoyée dans la requête (data URL, limite Vercel 4,5 Mo par requête) ; au-delà : Vercel Blob. */
export const up = async (b: Blob, name: string, inlineMax = 1.4e6) => b.size <= inlineMax ? dataUrl(b) :
  (await upload(`logo-batch-inputs/${Date.now()}-${name}`, b, { access: 'public', handleUploadUrl: '/api/blob-upload', contentType: b.type || 'image/jpeg' })).url

export async function api(payload: Record<string, unknown>, endpoint = '/api/studio/logo-batch') {
  const r = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
  const text = await r.text()
  let j: any
  try { j = JSON.parse(text) } catch { throw new Error(`HTTP ${r.status} : ${text.replace(/<[^>]+>/g, ' ').trim().slice(0, 160)}`) }
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { cost: j.cost ?? 0 })
  return j
}

/** Photo du vrai logo → URL envoyable (réduite à 1536 px). */
export const logoUrl = (f: Blob) => loadBitmap(f).then(bm => toBlob(scaled(bm, 1536), 'image/jpeg', 0.92)).then(b => up(b, 'logo.jpg'))

/** Zone en pixels de l'image. */
export type Zone = { x: number; y: number; w: number; h: number }
export type FixResult = { skipped?: boolean; description?: string; before?: string; after?: string }

/**
 * Corrige UN logo sur le canvas `main` (modifié sur place).
 * - sans zone : Gemini cherche le logo sur toute l'image ;
 * - zone (exact = false) : Gemini cherche dans la zone agrandie ; s'il ne trouve pas, la zone elle-même est prise ;
 * - zone (exact = true) : la zone est la position du logo, pas de localisation.
 * Logo introuvable sans zone → { skipped: true }. Les coûts sont remontés au fur et à mesure par addCost.
 */
export async function fixLogo(main: HTMLCanvasElement, rUrl: string, opts: {
  zone?: Zone; exact?: boolean; onStep?: (s: string) => void; onBefore?: (r: FixResult) => void; addCost?: (c: number) => void
} = {}): Promise<FixResult> {
  const { zone, exact, onStep = () => {}, addCost = () => {} } = opts
  const W = main.width, H = main.height
  const out: FixResult = {}
  const fromZone = (z: Zone) => [z.x, z.y, z.x + z.w, z.y + z.h]
  let boxes: number[][] // [x0, y0, x1, y1] en pixels

  if (zone && exact) {
    boxes = [fromZone(zone)]
  } else {
    // région de recherche : toute l'image, ou la zone agrandie de 50 % (min 256 px)
    let rx = 0, ry = 0, rw = W, rh = H
    if (zone) {
      const m = Math.max(0.5 * Math.max(zone.w, zone.h), (256 - Math.min(zone.w, zone.h)) / 2, 0)
      rx = Math.max(0, Math.round(zone.x - m)); ry = Math.max(0, Math.round(zone.y - m))
      rw = Math.min(W - rx, Math.round(zone.w + 2 * m)); rh = Math.min(H - ry, Math.round(zone.h + 2 * m))
    }
    onStep('envoi…')
    const region = canvasOf(rw, rh); region.getContext('2d')!.drawImage(main, rx, ry, rw, rh, 0, 0, rw, rh)
    const visualUrl = await toBlob(scaled(region, 2048), 'image/jpeg', 0.9).then(b => up(b, 'visuel.jpg'))
    onStep('localisation…')
    let loc: any = null
    try { loc = await api({ action: 'locate', visualUrl, refUrl: rUrl }) } catch (e: any) {
      if (e?.cost) addCost(e.cost)
      if (!/introuvable/i.test(e?.message ?? '')) throw Object.assign(e, { cost: 0 })
      if (!zone) return { skipped: true }
    }
    if (loc) {
      addCost(loc.cost ?? 0)
      out.description = loc.description
      // logo présent plusieurs fois : toutes les occurrences sont corrigées (une seule si on a dessiné une zone)
      const all = ((loc.boxes as number[][] | undefined) ?? [loc.box as number[]]).slice(0, zone ? 1 : 4)
      boxes = all.map(([a, b, c, d]) => [rx + a * rw, ry + b * rh, rx + c * rw, ry + d * rh])
      if (boxes.length > 1) out.description = `${out.description ?? ''} (${boxes.length} emplacements)`.trim()
    } else { boxes = [fromZone(zone!)]; out.description = 'non trouvé par Gemini : zone dessinée utilisée' }
  }

  for (const [bi, [x0, y0, x1, y1]] of boxes.entries()) {
  const first = bi === 0

  const bw = x1 - x0, bh = y1 - y0
  if (bw < 2 || bh < 2) throw new Error('zone du logo vide')
  const side = Math.round(Math.min(Math.max(4 * Math.max(bw, bh), 400), W, H))
  const L = Math.round(Math.min(Math.max((x0 + x1) / 2 - side / 2, 0), W - side))
  const T = Math.round(Math.min(Math.max((y0 + y1) / 2 - side / 2, 0), H - side))
  const pad = 0.25 * Math.max(bw, bh) + 6
  const zx = Math.max(0, Math.round(x0 - 2 * pad)), zy = Math.max(0, Math.round(y0 - 2 * pad))
  const zw = Math.min(W - zx, Math.round(bw + 4 * pad)), zh = Math.min(H - zy, Math.round(bh + 4 * pad))
  if (first) { out.before = thumb(main, zx, zy, zw, zh); opts.onBefore?.({ ...out }) }

  onStep(`correction Gemini${boxes.length > 1 ? ` ${bi + 1}/${boxes.length}` : ''} (30 s à 1 min)…`)
  const crop = canvasOf(1024, 1024)
  crop.getContext('2d')!.drawImage(main, L, T, side, side, 0, 0, 1024, 1024)
  const cropUrl = await up(await toBlob(crop, 'image/jpeg', 0.95), 'crop.jpg')
  const ed = await api({ action: 'edit', cropUrl, refUrl: rUrl })
  addCost(ed.cost ?? 0)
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
  main.getContext('2d')!.drawImage(tmp, L, T)
  if (first) out.after = thumb(main, zx, zy, zw, zh)
  }
  return out
}
