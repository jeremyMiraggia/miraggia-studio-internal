/**
 * Retouches Photoshop : garde le visuel « bonne qualité » et n'y recolle que ce qui change vraiment
 * sur le visuel « bon produit » (souvent dégradé partout par sa repasse IA).
 *
 * Calcul pur sur des pixels (ni DOM, ni serveur, ni IA) : tourne dans lib/fusion.worker.ts.
 *   1. align   : recale le bon produit sur la bonne qualité (cadrage, taille, léger décalage)
 *   2. prepare : images réduites, carte des différences, écart de teinte local
 *   3. detect  : zone à recoller (modifiable ensuite au pinceau)
 *   4. compose : fusion en pleine définition, uniquement dans la zone
 */
export type Pixels = { data: Uint8ClampedArray; width: number; height: number }
export type Patch = { x: number; y: number; width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> }

/** Côté long de travail pour la détection ; les distances ci-dessous sont données à cette taille. */
const WORK = 2000

/* ───────────── outils image ───────────── */

/** Réduction par moyenne de surface. ch = canaux lus dans src (pas de stride pixels). */
function shrink(src: ArrayLike<number>, sw: number, sh: number, stride: number, ch: number, w: number, h: number): Float32Array {
  const span = (n: number, m: number) => Array.from({ length: m }, (_, i) => {
    const a = (i * n) / m, b = ((i + 1) * n) / m, i0 = Math.floor(a), i1 = Math.max(i0 + 1, Math.min(n, Math.ceil(b - 1e-9)))
    const wt: number[] = []
    for (let k = i0; k < i1; k++) wt.push(Math.min(b, k + 1) - Math.max(a, k))
    const s = wt.reduce((x, y) => x + y, 0)
    return { i0, wt: wt.map(x => x / s) }
  })
  const xs = span(sw, w), ys = span(sh, h)
  const out = new Float32Array(w * h * ch), row = new Float32Array(w * ch)
  for (let y = 0; y < h; y++) {
    const { i0, wt } = ys[y]
    for (let j = 0; j < wt.length; j++) {
      const base = (i0 + j) * sw
      row.fill(0)
      for (let x = 0; x < w; x++) {
        const cx = xs[x]
        for (let k = 0; k < cx.wt.length; k++) {
          const o = (base + cx.i0 + k) * stride
          for (let c = 0; c < ch; c++) row[x * ch + c] += src[o + c] * cx.wt[k]
        }
      }
      const oy = y * w * ch
      for (let i = 0; i < row.length; i++) out[oy + i] += row[i] * wt[j]
    }
  }
  return out
}

/** Flou gaussien séparable, bords répétés ; au-delà de 4 px, trois moyennes glissantes. */
function blur(src: Float32Array, w: number, h: number, ch: number, sigma: number): Float32Array {
  let cur = src
  const pass = (n: number, m: number, step: number, line: number, f: (get: (i: number) => number, set: (i: number, v: number) => void) => void) => {
    const out = new Float32Array(cur.length), s = cur
    for (let j = 0; j < m; j++) for (let c = 0; c < ch; c++) {
      const o = j * line + c
      f(i => s[o + (i < 0 ? 0 : i >= n ? n - 1 : i) * step], (i, v) => { out[o + i * step] = v })
    }
    cur = out
  }
  const both = (f: (n: number) => (get: (i: number) => number, set: (i: number, v: number) => void) => void) => {
    pass(w, h, ch, w * ch, f(w)); pass(h, w, w * ch, ch, f(h))
  }
  if (sigma > 4) {
    const r = Math.max(1, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2))
    for (let k = 0; k < 3; k++) both(n => (get, set) => {
      let s = 0
      for (let i = -r; i <= r; i++) s += get(i)
      for (let i = 0; i < n; i++) { set(i, s / (2 * r + 1)); s += get(i + r + 1) - get(i - r) }
    })
  } else {
    const r = Math.max(1, Math.ceil(3 * sigma)), k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)))
    const sum = k.reduce((a, b) => a + b, 0)
    both(n => (get, set) => {
      for (let i = 0; i < n; i++) { let s = 0; for (let t = -r; t <= r; t++) s += k[t + r] * get(i + t); set(i, s / sum) }
    })
  }
  return cur
}

/** Distance² au pixel allumé le plus proche (Felzenszwalb) : dilater / éroder à n'importe quel rayon coûte pareil. */
function dist2(on: (i: number) => boolean, w: number, h: number): Float32Array {
  const INF = 1e12, d = new Float32Array(w * h), n = Math.max(w, h)
  const f = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1)
  for (let i = 0; i < d.length; i++) d[i] = on(i) ? 0 : INF
  const line = (o: number, step: number, len: number) => {
    for (let i = 0; i < len; i++) f[i] = d[o + i * step]
    let k = 0
    v[0] = 0; z[0] = -Infinity; z[1] = Infinity
    for (let q = 1; q < len; q++) {
      let s = (f[q] + q * q - f[v[k]] - v[k] * v[k]) / (2 * q - 2 * v[k])
      while (s <= z[k]) { k--; s = (f[q] + q * q - f[v[k]] - v[k] * v[k]) / (2 * q - 2 * v[k]) }
      v[++k] = q; z[k] = s; z[k + 1] = Infinity
    }
    k = 0
    for (let q = 0; q < len; q++) { while (z[k + 1] < q) k++; d[o + q * step] = (q - v[k]) ** 2 + f[v[k]] }
  }
  for (let x = 0; x < w; x++) line(x, w, h)
  for (let y = 0; y < h; y++) line(y * w, 1, w)
  return d
}
type Mask = Uint8Array<ArrayBuffer>
const dilate = (m: Mask, w: number, h: number, r: number): Mask => { const d = dist2(i => m[i] > 0, w, h), r2 = r * r; return Uint8Array.from(d, v => (v <= r2 ? 1 : 0)) }
const erode = (m: Mask, w: number, h: number, r: number): Mask => { const d = dist2(i => !m[i], w, h), r2 = r * r; return Uint8Array.from(d, v => (v > r2 ? 1 : 0)) }
const open = (m: Mask, w: number, h: number, r: number) => dilate(erode(m, w, h, r), w, h, r)
const close = (m: Mask, w: number, h: number, r: number) => erode(dilate(m, w, h, r), w, h, r)

/** RGB → Lab, sur l'échelle 0–255 (L × 2,55). */
function toLab(rgb: Float32Array): Float32Array {
  const out = new Float32Array(rgb.length)
  const lin = new Float32Array(1025)
  for (let i = 0; i <= 1024; i++) { const c = i / 1024; lin[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
  const L = (v: number) => lin[Math.max(0, Math.min(1024, Math.round((v / 255) * 1024)))]
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116)
  for (let i = 0; i < rgb.length; i += 3) {
    const r = L(rgb[i]), g = L(rgb[i + 1]), b = L(rgb[i + 2])
    const x = f((0.412453 * r + 0.35758 * g + 0.180423 * b) / 0.950456), y = f(0.212671 * r + 0.71516 * g + 0.072169 * b), z = f((0.019334 * r + 0.119193 * g + 0.950227 * b) / 1.088754)
    out[i] = (116 * y - 16) * 2.55; out[i + 1] = 500 * (x - y); out[i + 2] = 200 * (y - z)
  }
  return out
}

/* ───────────── 1. recalage ───────────── */

/** Passage bonne qualité → bon produit, en coordonnées 0–1 : u' = a0 + a1·u + a2·v, v' = a3 + a4·u + a5·v */
export type Affine = [number, number, number, number, number, number]

function solve(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
  for (let i = 0; i < n; i++) {
    let p = i
    for (let r = i + 1; r < n; r++) if (Math.abs(A[r * n + i]) > Math.abs(A[p * n + i])) p = r
    if (Math.abs(A[p * n + i]) < 1e-9) return null
    if (p !== i) { for (let c = 0; c < n; c++) [A[i * n + c], A[p * n + c]] = [A[p * n + c], A[i * n + c]]; [b[i], b[p]] = [b[p], b[i]] }
    for (let r = 0; r < n; r++) if (r !== i) {
      const f = A[r * n + i] / A[i * n + i]
      if (f) { for (let c = i; c < n; c++) A[r * n + c] -= f * A[i * n + c]; b[r] -= f * b[i] }
    }
  }
  return b.map((v, i) => v / A[i * n + i])
}

/** Recalage par moindres carrés robustes, du plus flou au plus net : les zones retouchées sont ignorées d'elles-mêmes. */
export function align(a: Pixels, b: Pixels): { map: Affine; match: number } {
  const longest = Math.max(a.width, a.height)
  const levels = [120, 240, 480, 960].filter(l => l < longest * 1.5)
  const gray = (p: Pixels, w: number, h: number): Float32Array => {
    const c = shrink(p.data, p.width, p.height, 4, 3, w, h), g = new Float32Array(w * h)
    for (let i = 0; i < g.length; i++) g[i] = 0.299 * c[i * 3] + 0.587 * c[i * 3 + 1] + 0.114 * c[i * 3 + 2]
    return blur(g, w, h, 1, 1)
  }
  const pyr = levels.map(l => {
    const w = Math.max(8, Math.round((a.width * l) / longest)), h = Math.max(8, Math.round((a.height * l) / longest))
    return { w, h, ia: gray(a, w, h), ib: gray(b, w, h) }
  })

  const refine = (start: Affine): { map: Affine; match: number } => {
    // Paramètres en pixels du niveau, avec X, Y centrés et divisés par la hauteur
    let q = start, match = 0
    for (const { w, h, ia, ib } of pyr) {
      const n = 8, step = w * h > 250000 ? 2 : 1
      let gain = 1, bias = 0, sigma = 20
      for (let it = 0; it < 25; it++) {
        const A = new Float64Array(n * n), B = new Float64Array(n), J = new Float64Array(n), res: number[] = []
        let close = 0, total = 0
        for (let y = 1; y < h - 1; y += step) for (let x = 1; x < w - 1; x += step) {
          const u = (x + 0.5) / w, v = (y + 0.5) / h
          const px = (q[0] + q[1] * u + q[2] * v) * w - 0.5, py = (q[3] + q[4] * u + q[5] * v) * h - 0.5
          if (px < 1 || py < 1 || px >= w - 2 || py >= h - 2) continue
          const x0 = px | 0, y0 = py | 0, fx = px - x0, fy = py - y0, o = y0 * w + x0
          const at = (k: number) => (ib[k] * (1 - fx) + ib[k + 1] * fx) * (1 - fy) + (ib[k + w] * (1 - fx) + ib[k + w + 1] * fx) * fy
          const val = at(o), gx = (at(o + 1) - at(o - 1)) / 2, gy = (at(o + w) - at(o - w)) / 2
          const r = gain * val + bias - ia[y * w + x]
          total++; if (Math.abs(r) < 12) close++
          if (total % 7 === 0) res.push(Math.abs(r))
          const t = r / (4.7 * sigma); if (Math.abs(t) >= 1) continue
          const wt = (1 - t * t) ** 2
          J[0] = gain * gx * w; J[1] = J[0] * (u - 0.5); J[2] = J[0] * (v - 0.5)
          J[3] = gain * gy * h; J[4] = J[3] * (u - 0.5); J[5] = J[3] * (v - 0.5)
          J[6] = val; J[7] = 100
          for (let i = 0; i < n; i++) { const c = wt * J[i]; B[i] -= c * r; for (let j = i; j < n; j++) A[i * n + j] += c * J[j] }
        }
        // couverture : un cadrage qui sort de l'image ne doit pas paraître meilleur
        match = total ? (close / total) * Math.min(1, total / (((w - 2) * (h - 2)) / (step * step)) + 0.1) : 0
        if (total < 50) break
        for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) A[i * n + j] = A[j * n + i]
        for (let i = 0; i < n; i++) A[i * n + i] *= 1 + 1e-6
        const d = solve(A, B, n)
        if (!d) break
        q = [q[0] + d[0] - 0.5 * (d[1] + d[2]), q[1] + d[1], q[2] + d[2], q[3] + d[3] - 0.5 * (d[4] + d[5]), q[4] + d[4], q[5] + d[5]]
        gain += d[6]; bias += d[7] * 100
        res.sort((x, y) => x - y)
        sigma = Math.max(1.5, 1.4826 * (res[res.length >> 1] ?? 1))
        if (it > 3 && Math.max(Math.abs(d[0]), Math.abs(d[1]), Math.abs(d[2])) * w < 0.01 && Math.max(Math.abs(d[3]), Math.abs(d[4]), Math.abs(d[5])) * h < 0.01) break
      }
    }
    return { map: q, match }
  }

  const starts: Affine[] = [[0, 1, 0, 0, 0, 1]]
  // Proportions différentes : image étirée (léger arrondi de l'IA) ou recadrée ; on garde le meilleur des deux
  const k = (a.width / a.height) / (b.width / b.height)
  if (Math.abs(k - 1) > 0.004) {
    starts.push([0.5 - k / 2, k, 0, 0, 0, 1])
    starts.push([0, 1, 0, 0.5 - 0.5 / k, 0, 1 / k])
  }
  return starts.map(refine).reduce((x, y) => (y.match > x.match ? y : x))
}

/** Ramène b dans le repère et la taille de a (bicubique). Alpha = 0 hors de l'image b. */
export function warp(a: Pixels, b: Pixels, m: Affine): Uint8ClampedArray<ArrayBuffer> {
  const { width: W, height: H } = a
  // b nettement plus grande : on la réduit d'abord, sinon crénelage
  let src: ArrayLike<number> = b.data, sw = b.width, sh = b.height, st = 4
  if (sw > W * 1.4) {
    const w = W, h = Math.round((sh * W) / sw)
    src = shrink(b.data, sw, sh, 4, 3, w, h); sw = w; sh = h; st = 3
  }
  const out = new Uint8ClampedArray(W * H * 4)
  const cub = (t: number, k: Float64Array) => {
    const t2 = t * t, t3 = t2 * t
    k[0] = -0.5 * t3 + t2 - 0.5 * t; k[1] = 1.5 * t3 - 2.5 * t2 + 1; k[2] = -1.5 * t3 + 2 * t2 + 0.5 * t; k[3] = 0.5 * t3 - 0.5 * t2
  }
  const kx = new Float64Array(4), ky = new Float64Array(4), ix = new Int32Array(4)
  for (let y = 0, o = 0; y < H; y++) for (let x = 0; x < W; x++, o += 4) {
    const u = (x + 0.5) / W, v = (y + 0.5) / H
    const px = (m[0] + m[1] * u + m[2] * v) * sw - 0.5, py = (m[3] + m[4] * u + m[5] * v) * sh - 0.5
    if (px < -1 || py < -1 || px > sw || py > sh) continue
    const x0 = Math.floor(px), y0 = Math.floor(py)
    cub(px - x0, kx); cub(py - y0, ky)
    for (let i = 0; i < 4; i++) ix[i] = Math.max(0, Math.min(sw - 1, x0 - 1 + i)) * st
    let r = 0, g = 0, bl = 0
    for (let j = 0; j < 4; j++) {
      const row = Math.max(0, Math.min(sh - 1, y0 - 1 + j)) * sw * st
      for (let i = 0; i < 4; i++) { const w = kx[i] * ky[j], p = row + ix[i]; r += w * src[p]; g += w * src[p + 1]; bl += w * src[p + 2] }
    }
    out[o] = r; out[o + 1] = g; out[o + 2] = bl; out[o + 3] = 255
  }
  return out
}

/* ───────────── 2. préparation ───────────── */

export type Prepared = { w: number; h: number; u: number; labA: Float32Array; labB: Float32Array; diff: Float32Array; fine: Float32Array; shift: Float32Array }

export function prepare(a: Pixels, warped: Uint8ClampedArray): Prepared {
  const s = Math.min(1, WORK / Math.max(a.width, a.height))
  const w = Math.max(1, Math.round(a.width * s)), h = Math.max(1, Math.round(a.height * s)), u = Math.max(w, h) / WORK
  const A = shrink(a.data, a.width, a.height, 4, 3, w, h)
  const B4 = shrink(warped, a.width, a.height, 4, 4, w, h), B = new Float32Array(w * h * 3)
  for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) B[i * 3 + c] = B4[i * 4 + 3] > 254 ? B4[i * 4 + c] : A[i * 3 + c]
  const fa = blur(A, w, h, 3, 2 * u), fb = blur(B, w, h, 3, 2 * u)
  const labA = toLab(fa), labB = toLab(fb), diff = new Float32Array(w * h), fine = new Float32Array(w * h)

  // Écart de teinte local, mesuré seulement là où les deux images montrent la même chose
  const num = new Float32Array(w * h * 3), den = new Float32Array(w * h)
  for (let i = 0; i < w * h; i++) {
    const o = i * 3
    fine[i] = Math.min(60, Math.max(Math.abs(A[o] - B[o]), Math.abs(A[o + 1] - B[o + 1]), Math.abs(A[o + 2] - B[o + 2])))
    diff[i] = Math.hypot(labA[o] - labB[o], labA[o + 1] - labB[o + 1], labA[o + 2] - labB[o + 2])
    if (Math.max(Math.abs(fa[o] - fb[o]), Math.abs(fa[o + 1] - fb[o + 1]), Math.abs(fa[o + 2] - fb[o + 2])) < 14) {
      den[i] = 1
      for (let c = 0; c < 3; c++) num[o + c] = A[o + c] - B[o + c]
    }
  }
  const shift = blur(num, w, h, 3, 25 * u), d = blur(den, w, h, 1, 25 * u)
  for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) shift[i * 3 + c] /= d[i] + 0.02
  return { w, h, u, labA, labB, diff, fine, shift }
}

/* ───────────── 3. détection ───────────── */

/** threshold : plus bas = changements plus subtils. Renvoie un masque 0/1 à la taille de travail. */
export function detect({ w, h, u, labA, labB, diff }: Prepared, threshold: number): Mask {
  const n = w * h
  // Cœur : changements nets ET épais ; un simple décalage de contour reste fin et disparaît
  const core = open(Uint8Array.from(diff, d => (d > threshold ? 1 : 0)), w, h, 7 * u)
  if (!core.some(v => v)) return new Uint8Array(n)

  // + tout ce qui a changé et touche le cœur (bords de jambe, cheville…)
  const weak = open(Uint8Array.from(diff, d => (d > threshold * 0.4 ? 1 : 0)), w, h, 1.5 * u)
  const m = core.slice(), stack: number[] = []
  for (let i = 0; i < n; i++) if (m[i]) stack.push(i)
  while (stack.length) {
    const i = stack.pop()!, x = i % w
    for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) if (j >= 0 && j < n && weak[j] && !m[j]) { m[j] = 1; stack.push(j) }
  }

  // + l'ancien bord du vêtement (ourlet, couture) : on déborde sur la même matière, sans mordre sur le reste
  const around = dilate(core, w, h, 45 * u)
  for (let i = 0; i < n; i++) if (core[i]) around[i] = 0
  let kernel = erode(core, w, h, 4 * u)
  if (!kernel.some(v => v)) kernel = core
  let best: Mask = new Uint8Array(n), bestCount = 0
  for (const lab of [labA, labB]) {
    const med = [0, 1, 2].map(c => {
      const v: number[] = []
      for (let i = 0; i < n; i++) if (kernel[i]) v.push(lab[i * 3 + c])
      return v.sort((x, y) => x - y)[v.length >> 1]
    })
    const near = (l: Float32Array, i: number) => Math.hypot(l[i * 3] - med[0], l[i * 3 + 1] - med[1], l[i * 3 + 2] - med[2]) < 22
    const t: Mask = new Uint8Array(n)
    let count = 0
    for (let i = 0; i < n; i++) if (around[i] && near(labA, i) && near(labB, i)) { t[i] = 1; count++ }
    if (count > bestCount) { best = t; bestCount = count }
  }
  if (bestCount) { const wide = dilate(best, w, h, 15 * u); for (let i = 0; i < n; i++) if (wide[i] && around[i]) m[i] = 1 }
  return dilate(close(m, w, h, 5 * u), w, h, 3 * u)
}

/* ───────────── 4. fusion ───────────── */

/**
 * Opacité du bon produit (0–1). La zone reste pleine ; le fondu s'étend vers l'extérieur, sur fade px (pour une image
 * de 2000 px), et seulement là où les deux images montrent la même chose : ailleurs, il ferait un fantôme ou ramènerait un logo abîmé.
 */
export function opacity({ w, h, u, fine }: Prepared, mask: Uint8Array, fade: number): Float32Array {
  const alpha = blur(Float32Array.from(mask), w, h, 1, Math.max(0.8, 1.5 * u)), r = fade * u
  if (r < 1) return alpha
  const d = dist2(i => mask[i] > 0, w, h)
  // Écart de détail autour, mesuré hors de la zone : faible sur le tissu et le fond, fort sur un logo redessiné par l'IA
  const num = blur(fine.map((v, i) => (mask[i] ? 0 : v)), w, h, 1, 5 * u), den = blur(Float32Array.from(mask, v => (v ? 0 : 1)), w, h, 1, 5 * u)
  const same = num.map((v, i) => Math.max(0, Math.min(1, (14 - v / Math.max(den[i], 1e-3)) / 6)))
  const ramp = new Float32Array(w * h)
  for (let i = 0; i < ramp.length; i++) {
    const t = 1 - Math.sqrt(d[i]) / r
    if (t > 0) ramp[i] = t * t * (3 - 2 * t) * same[i]
  }
  for (let i = 0; i < alpha.length; i++) if (ramp[i] > alpha[i]) alpha[i] = ramp[i]
  return alpha
}

/** Renvoie seulement le rectangle modifié ; null si la zone est vide. fade : largeur du fondu, voir opacity. */
export function compose(a: Pixels, warped: Uint8ClampedArray, p: Prepared, mask: Uint8Array, fade: number): Patch | null {
  const { width: W, height: H } = a, { w, h } = p
  let x0 = w, y0 = h, x1 = -1, y1 = -1
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) if (mask[i]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y }
  if (x1 < 0) return null
  const alpha = opacity(p, mask, fade)
  const pad = 8 + Math.ceil(fade * p.u), sx = w / W, sy = h / H
  const X0 = Math.max(0, Math.floor((x0 - pad) / sx)), Y0 = Math.max(0, Math.floor((y0 - pad) / sy))
  const X1 = Math.min(W, Math.ceil((x1 + 1 + pad) / sx)), Y1 = Math.min(H, Math.ceil((y1 + 1 + pad) / sy))
  const pw = X1 - X0, ph = Y1 - Y0, data = new Uint8ClampedArray(pw * ph * 4)
  for (let y = Y0; y < Y1; y++) {
    data.set(a.data.subarray((y * W + X0) * 4, (y * W + X1) * 4), (y - Y0) * pw * 4)
    const fy = Math.max(0, Math.min(h - 1, (y + 0.5) * sy - 0.5)), j0 = fy | 0, j1 = Math.min(h - 1, j0 + 1), ty = fy - j0
    for (let x = X0; x < X1; x++) {
      const fx = Math.max(0, Math.min(w - 1, (x + 0.5) * sx - 0.5)), i0 = fx | 0, i1 = Math.min(w - 1, i0 + 1), tx = fx - i0
      const k00 = (1 - tx) * (1 - ty), k10 = tx * (1 - ty), k01 = (1 - tx) * ty, k11 = tx * ty
      const p00 = j0 * w + i0, p10 = j0 * w + i1, p01 = j1 * w + i0, p11 = j1 * w + i1
      const al = alpha[p00] * k00 + alpha[p10] * k10 + alpha[p01] * k01 + alpha[p11] * k11
      const s = (y * W + x) * 4
      if (al < 0.004 || !warped[s + 3]) continue
      const o = ((y - Y0) * pw + x - X0) * 4
      for (let c = 0; c < 3; c++) {
        const e = p.shift[p00 * 3 + c] * k00 + p.shift[p10 * 3 + c] * k10 + p.shift[p01 * 3 + c] * k01 + p.shift[p11 * 3 + c] * k11
        data[o + c] = a.data[s + c] * (1 - al) + (warped[s + c] + e) * al
      }
    }
  }
  return { x: X0, y: Y0, width: pw, height: ph, data }
}
