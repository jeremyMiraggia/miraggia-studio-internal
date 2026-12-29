/**
 * Mode Batch de Retouches Photoshop : retrouve quel visuel « bon produit » va avec quel visuel « bonne qualité »,
 * d'après l'image. Le nom du fichier ne sert qu'à départager deux visuels quasi identiques.
 */
import { align, type Pixels } from './fusion'

/** Vignette réduite d'un visuel : grid = grille de couleurs pour trier, small = petite image pour superposer. */
export type Signature = { grid: Float32Array; ratio: number; small: Pixels; name: string }
export type Pair = { good: number; product: number | null; score: number; sure: boolean }

const G = 24
/** Côté long de la petite image de comparaison. */
export const SMALL = 160

/** small : le visuel réduit à SMALL px de côté long. ratio : largeur / hauteur d'origine. */
export function signature(small: Pixels, ratio: number, name: string): Signature {
  const { data, width: w, height: h } = small, grid = new Float32Array(G * G * 3), n = new Float32Array(G * G)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const g = Math.floor((y * G) / h) * G + Math.floor((x * G) / w), o = (y * w + x) * 4
    n[g]++
    for (let c = 0; c < 3; c++) grid[g * 3 + c] += data[o + c]
  }
  for (let i = 0; i < grid.length; i++) grid[i] /= n[(i / 3) | 0] || 1
  return { grid, ratio, small, name }
}

/** Écart moyen de couleur (0 = identique), en tolérant un cadrage décalé d'une case. */
function coarse(a: Signature, b: Signature): number {
  if (Math.abs(Math.log(a.ratio / b.ratio)) > 0.25) return 99
  let best = 99
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    let s = 0, k = 0
    for (let y = 1; y < G - 1; y++) for (let x = 1; x < G - 1; x++) {
      const i = (y * G + x) * 3, j = ((y + dy) * G + x + dx) * 3
      // plafonné : la zone retouchée ne doit pas faire rater la paire
      s += Math.min(45, (Math.abs(a.grid[i] - b.grid[j]) + Math.abs(a.grid[i + 1] - b.grid[j + 1]) + Math.abs(a.grid[i + 2] - b.grid[j + 2])) / 3); k++
    }
    best = Math.min(best, s / k)
  }
  return best
}

/** « 12_Pantalon_final (2).png » → « 12_pantalon » : les suffixes habituels de retouche ne comptent pas. */
export const stem = (name: string) => name.split('/').pop()!.replace(/\.[a-z0-9]+$/i, '').toLowerCase()
  .replace(/([ _-]*(\(\d+\)|final|fusion|retouch\w*|corrig\w*|bon[ _-]?produit|bonne[ _-]?qualit\w*|free[ _-]?prompt|copie|copy))+$/i, '').trim()

/** Ressemblance 0–1 après superposition, couleur comprise. */
function similarity(a: Signature, b: Signature): number {
  const { map, match } = align(a.small, b.small)
  const { width: w, height: h, data } = a.small, B = b.small
  let sum = 0, n = 0
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const u = (x + 0.5) / w, v = (y + 0.5) / h
    const px = Math.floor((map[0] + map[1] * u + map[2] * v) * B.width), py = Math.floor((map[3] + map[4] * u + map[5] * v) * B.height)
    if (px < 0 || py < 0 || px >= B.width || py >= B.height) continue
    const o = (y * w + x) * 4, p = (py * B.width + px) * 4
    sum += Math.max(0, 1 - (Math.abs(data[o] - B.data[p]) + Math.abs(data[o + 1] - B.data[p + 1]) + Math.abs(data[o + 2] - B.data[p + 2])) / 3 / 30); n++
  }
  return n < w * h * 0.5 ? 0 : 0.5 * match + (0.5 * sum) / n
}

/** Candidats comparés finement pour chaque visuel. */
const TOP = 5
const NAME_BONUS = 0.03

/** Associe les deux listes. tick est appelé régulièrement, pour afficher l'avancement et laisser respirer l'interface. */
export async function pairUp(good: Signature[], product: Signature[], tick?: (done: number) => Promise<void> | void): Promise<Pair[]> {
  const all: { g: number; p: number; s: number }[] = []
  const stems = product.map(p => stem(p.name))
  for (let g = 0; g < good.length; g++) {
    const near = product.map((p, i) => ({ i, d: coarse(good[g], p) })).filter(x => x.d < 30).sort((x, y) => x.d - y.d)
    const name = stem(good[g].name), keep = near.slice(0, TOP)
    const same = near.slice(TOP).find(x => stems[x.i] === name); if (same) keep.push(same)
    for (const { i } of keep) all.push({ g, p: i, s: similarity(good[g], product[i]) + (stems[i] === name ? NAME_BONUS : 0) })
    await tick?.(g + 1)
  }
  all.sort((x, y) => y.s - x.s)
  const out: Pair[] = good.map((_, g) => ({ good: g, product: null, score: 0, sure: false })), used = new Set<number>()
  for (const { g, p, s } of all) {
    if (out[g].product !== null || used.has(p) || s < 0.6) continue
    used.add(p)
    // Sûr = nettement devant toute autre possibilité, dans un sens comme dans l'autre
    const rival = Math.max(0, ...all.filter(x => (x.g === g) !== (x.p === p)).map(x => x.s))
    out[g] = { good: g, product: p, score: s, sure: s > 0.8 && s - rival > 0.02 }
  }
  return out
}
