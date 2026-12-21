'use client'
/**
 * Moteur de l'onglet 🙂 Repasse Visage. Pour un visage : recadrage carré autour, retouche par Gemini d'après les
 * photos de la personne, puis seul un ovale autour du visage est repris (bords adoucis). Le reste du visuel ne bouge pas.
 * Avant recollage, on compare le tour du visage à l'original pour annuler un décalage ou un voile de couleur de Gemini.
 */
import { api, canvasOf, loadBitmap, scaled, toBlob, up, type Zone } from '@/lib/logoGemini'

const ENDPOINT = '/api/studio/face-fix'
export type FaceModel = 'nb3' | 'pro'
/** Morceau retouché, transparent hors du visage, à poser en (x, y) sur le visuel. */
export type Patch = { canvas: HTMLCanvasElement; x: number; y: number; warning?: string }
export type Match = { faces: { box: number[]; person: number; description: string }[]; refs: number[]; cost: number }

const jpeg = async (f: Blob, side: number, q: number) => { const bm = await loadBitmap(f); const c = scaled(bm, side); bm.close(); return toBlob(c, 'image/jpeg', q) }
/** Photo de visage pour la retouche (1536 px). */
export const faceUrl = (f: Blob) => jpeg(f, 1536, 0.92).then(b => up(b, 'visage.jpg', 0.5e6))

export async function matchFaces(visual: HTMLCanvasElement, refs: Blob[]): Promise<Match> {
  const visualUrl = await toBlob(scaled(visual, 2048), 'image/jpeg', 0.9).then(b => up(b, 'visuel.jpg'))
  const refUrls = await Promise.all(refs.map(f => jpeg(f, 768, 0.85).then(b => up(b, 'visage.jpg', 0.15e6))))
  return api({ action: 'match', visualUrl, refUrls }, ENDPOINT)
}

/** Recadrage carré autour du visage. Peut dépasser du visuel si le visage remplit le cadre. */
export function cropOf(box: Zone, W: number, H: number) {
  const m = Math.max(box.w, box.h)
  const side = Math.round(Math.max(1.4 * m, Math.min(Math.max(2.4 * m, 400), W, H)))
  const at = (center: number, max: number) => Math.round(side <= max ? Math.min(Math.max(center - side / 2, 0), max - side) : (max - side) / 2)
  return { side, x: at(box.x + box.w / 2, W), y: at(box.y + box.h / 2, H) }
}

const N = 256       // taille de comparaison
const SHIFT = 8     // décalage maximal cherché (≈ 3 % du recadrage)
const pixels = (src: CanvasImageSource) => {
  const c = canvasOf(N, N), ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingQuality = 'high'; ctx.drawImage(src, 0, 0, N, N)
  return ctx.getImageData(0, 0, N, N).data
}
const median = (a: number[]) => { const s = a.sort((x, y) => x - y); return s[s.length >> 1] ?? 0 }

/**
 * Compare l'original et la retouche autour du visage (ovale exclu).
 * dx, dy = décalage à appliquer à la retouche (fraction du côté) ; color = correction R, V, B ; gap = écart restant.
 */
export function compareAround(orig: Uint8ClampedArray, edit: Uint8ClampedArray, inside: (u: number, v: number) => boolean) {
  const pts: number[] = []
  for (let y = SHIFT; y < N - SHIFT; y++) for (let x = SHIFT; x < N - SHIFT; x++)
    if (orig[(y * N + x) * 4 + 3] === 255 && !inside((x + 0.5) / N, (y + 0.5) / N)) pts.push(y * N + x)
  if (pts.length < 500) return { dx: 0, dy: 0, color: [0, 0, 0], gap: 0 }
  const gray = (d: Uint8ClampedArray) => {
    const g = new Float32Array(N * N)
    for (let i = 0; i < g.length; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]
    return g
  }
  const a = gray(orig), b = gray(edit)
  const score = (dx: number, dy: number) => { let s = 0; for (const p of pts) s += Math.abs(a[p] - b[p - dy * N - dx]); return s / pts.length }
  const zero = score(0, 0)
  let best = { dx: 0, dy: 0, s: zero }
  for (let dy = -SHIFT; dy <= SHIFT; dy++) for (let dx = -SHIFT; dx <= SHIFT; dx++) {
    const s = score(dx, dy)
    if (s < best.s) best = { dx, dy, s }
  }
  // gain négligeable (fond uni) : on ne déplace rien
  if (best.s > zero * 0.95) best = { dx: 0, dy: 0, s: zero }
  // précision sous le pixel (parabole sur les voisins)
  const sub = (m: number, c: number, p: number) => { const d = m - 2 * c + p; return d > 0 ? Math.max(-0.5, Math.min(0.5, (m - p) / (2 * d))) : 0 }
  const moved = best.dx !== 0 || best.dy !== 0
  const fx = moved && Math.abs(best.dx) < SHIFT ? sub(score(best.dx - 1, best.dy), best.s, score(best.dx + 1, best.dy)) : 0
  const fy = moved && Math.abs(best.dy) < SHIFT ? sub(score(best.dx, best.dy - 1), best.s, score(best.dx, best.dy + 1)) : 0
  const off = best.dy * N + best.dx
  const color = [0, 1, 2].map(c => Math.max(-12, Math.min(12, median(pts.map(p => orig[p * 4 + c] - edit[(p - off) * 4 + c])))))
  return { dx: (best.dx + fx) / N, dy: (best.dy + fy) / N, color, gap: best.s }
}

/** Retouche UN visage. `main` = état actuel du visuel, non modifié. */
export async function fixFace(main: HTMLCanvasElement, box: Zone, refUrls: string[], model: FaceModel, addCost: (c: number) => void): Promise<Patch> {
  const { side, x, y } = cropOf(box, main.width, main.height)
  const orig = canvasOf(side, side); orig.getContext('2d')!.drawImage(main, -x, -y)
  // Envoi et sortie à la définition du visage, pour ne pas l'adoucir
  const px = Math.min(2048, Math.max(1024, side))
  const sent = canvasOf(px, px), sctx = sent.getContext('2d')!
  sctx.fillStyle = '#fff'; sctx.fillRect(0, 0, px, px); sctx.imageSmoothingQuality = 'high'
  sctx.drawImage(orig, 0, 0, px, px)
  const cropUrl = await up(await toBlob(sent, 'image/jpeg', 0.95), 'crop.jpg')
  const size = side <= 1100 ? '1K' : side <= 2300 ? '2K' : '4K'
  let ed: any
  try { ed = await api({ action: 'edit', cropUrl, refUrls: refUrls.slice(0, 3), size, model }, ENDPOINT) }
  catch (e: any) { if (e?.cost) addCost(e.cost); throw e }
  addCost(ed.cost ?? 0)
  const edited = await loadBitmap(await fetch(ed.image).then(r => r.blob()))

  const cx = box.x + box.w / 2 - x, cy = box.y + box.h / 2 - y
  const rx = box.w * 0.58, ry = box.h * 0.58
  const fit = compareAround(pixels(orig), pixels(edited), (u, v) => ((u * side - cx) / (rx * 1.3)) ** 2 + ((v * side - cy) / (ry * 1.3)) ** 2 <= 1)

  const canvas = canvasOf(side, side), ctx = canvas.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(edited, fit.dx * side, fit.dy * side, side, side); edited.close()
  if (fit.color.some(c => Math.abs(c) >= 0.5)) {
    const img = ctx.getImageData(0, 0, side, side)
    for (let o = 0; o < img.data.length; o += 4) for (let c = 0; c < 3; c++) img.data[o + c] += fit.color[c]
    ctx.putImageData(img, 0, 0)
  }
  const mask = canvasOf(side, side), mk = mask.getContext('2d')!
  mk.filter = `blur(${Math.max(2, Math.min(box.w, box.h) * 0.05)}px)`
  mk.beginPath(); mk.ellipse(cx, cy, rx, ry, 0, 0, 2 * Math.PI); mk.fill()
  ctx.globalCompositeOperation = 'destination-in'; ctx.drawImage(mask, 0, 0)
  return { canvas, x, y, warning: fit.gap > 14 ? 'Gemini a modifié le tour du visage : vérifie le raccord, ou refais.' : undefined }
}
