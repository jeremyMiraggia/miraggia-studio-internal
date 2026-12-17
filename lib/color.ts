/**
 * Colorimétrie appliquée côté navigateur (canvas), sans appel serveur ni IA :
 * balance des couleurs (comme Photoshop), puis vibrance et saturation.
 *
 * - La balance ne change que la couleur : la luminosité de chaque pixel est conservée.
 * - Le blanc pur et le noir pur ne bougent pas : un fond de packshot blanc reste blanc.
 */

/** Trois axes de -100 à +100 : cyan ↔ rouge, magenta ↔ vert, jaune ↔ bleu. */
export type Balance = { cr: number; mg: number; yb: number }
export type Range = 'all' | 'shadows' | 'mids' | 'highs'

export type ColorParams = Record<Range, Balance> & {
  /** -100 à +100 : agit surtout sur les couleurs ternes, ménage les peaux */
  vibrance: number
  /** -100 (noir et blanc) à +100 */
  saturation: number
}

const ZERO: Balance = { cr: 0, mg: 0, yb: 0 }
export const NEUTRAL_COLOR: ColorParams = { all: ZERO, shadows: ZERO, mids: ZERO, highs: ZERO, vibrance: 0, saturation: 0 }

/** Niveaux (0-255) ajoutés par cran : un voile rose courant fait 2 à 5 niveaux. */
const STEP = 0.5

const luma = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b

/** 1 partout, descend à 0 sur les derniers niveaux avant le blanc pur et le noir pur. */
const edge = (r: number, g: number, b: number) =>
  Math.min(1, (255 - Math.min(r, g, b)) / 10) * Math.min(1, Math.max(r, g, b) / 10)

/** Applique les réglages sur place. */
export function applyColor(img: { data: Uint8ClampedArray }, p: ColorParams): void {
  const { data } = img
  const { all, shadows, mids, highs } = p
  const hasBalance = [all, shadows, mids, highs].some(b => b.cr || b.mg || b.yb)
  const vib = p.vibrance / 100, sat = p.saturation / 100
  if (!hasBalance && !vib && !sat) return

  // Décalage R, V, B par niveau de luminosité, luminosité déjà compensée
  const lut = new Float32Array(256 * 3)
  for (let i = 0; i < 256; i++) {
    const l = i / 255
    const ws = (1 - l) * (1 - l), wm = 4 * l * (1 - l), wh = l * l
    const at = (k: keyof Balance) => STEP * (all[k] + ws * shadows[k] + wm * mids[k] + wh * highs[k])
    const r = at('cr'), g = at('mg'), b = at('yb'), d = luma(r, g, b)
    lut[i * 3] = r - d; lut[i * 3 + 1] = g - d; lut[i * 3 + 2] = b - d
  }

  for (let o = 0; o < data.length; o += 4) {
    let r = data[o], g = data[o + 1], b = data[o + 2]
    if (hasBalance) {
      const i = Math.round(luma(r, g, b)) * 3, w = edge(r, g, b)
      r += lut[i] * w; g += lut[i + 1] * w; b += lut[i + 2] * w
    }
    if (vib || sat) {
      const max = Math.max(r, g, b), min = Math.min(r, g, b)
      let f = 1 + sat
      if (vib && max > 0) {
        let k = vib * (1 - Math.min(1, (max - min) / max))
        // Teintes chair (entre rouge et jaune) : effet réduit, pour ne pas orangir les peaux
        if (vib > 0 && r > b && r >= g && g >= b) {
          const hue = (g - b) / (r - b)
          k *= 1 - 0.6 * Math.max(0, 1 - Math.abs(hue - 0.4) / 0.4)
        }
        f *= 1 + k
      }
      const l = luma(r, g, b)
      r = l + (r - l) * f; g = l + (g - l) * f; b = l + (b - l) * f
    }
    data[o] = r; data[o + 1] = g; data[o + 2] = b   // Uint8ClampedArray : clamp + arrondi auto
  }
}

/** Couleur moyenne autour d'un point (carré de 2 × radius + 1 pixels). */
export function sampleColor(img: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number, radius = 5): [number, number, number] {
  const sum = [0, 0, 0]
  let n = 0
  for (let j = Math.max(0, y - radius); j <= Math.min(img.height - 1, y + radius); j++)
    for (let i = Math.max(0, x - radius); i <= Math.min(img.width - 1, x + radius); i++) {
      const o = (j * img.width + i) * 4
      sum[0] += img.data[o]; sum[1] += img.data[o + 1]; sum[2] += img.data[o + 2]; n++
    }
  return [sum[0] / n, sum[1] / n, sum[2] / n]
}

/** Pipette : balance « toute l'image » qui rend cette couleur grise. null = blanc ou noir pur, ou zone trop colorée. */
export function neutralize([r, g, b]: [number, number, number]): Balance | null {
  const w = edge(r, g, b), l = luma(r, g, b)
  if (w < 0.2) return null
  const at = (c: number) => Math.round((l - c) / (STEP * w) * 2) / 2
  const out = { cr: at(r), mg: at(g), yb: at(b) }
  return Object.values(out).some(v => Math.abs(v) > 100) ? null : out
}
