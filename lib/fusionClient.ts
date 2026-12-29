/** Côté navigateur de Retouches Photoshop : dialogue avec le worker et opérations communes au visuel seul et au batch. */
import { decodeFile } from './grain'
import type { Patch } from './fusion'
import type { FusionRequest } from './fusion.worker'

export const DEFAULT_SENS = 60
/** Largeur du fondu autour de la zone, en px pour une image de 2000 px de haut. */
export const DEFAULT_FADE = 40
/** Sensibilité 0–100 → seuil de différence 55–5 (60 = réglage testé, seuil 25). */
export const thresholdOf = (s: number) => 55 - s / 2

export type Format = 'png' | 'jpg'
/** Le worker a été arrêté : le résultat attendu n'intéresse plus personne. */
export class Cancelled extends Error {}

type Waiting = { res: (v: any) => void; rej: (e: Error) => void; onProgress?: (n: number) => void }

export class FusionWorker {
  private worker: Worker | null = null
  private waiting = new Map<number, Waiting>()
  private id = 0

  stop() {
    this.worker?.terminate(); this.worker = null
    this.fail(new Cancelled())
  }
  private fail(e: Error) { const w = [...this.waiting.values()]; this.waiting.clear(); w.forEach(p => p.rej(e)) }

  ask<T>(req: FusionRequest, transfer: Transferable[] = [], onProgress?: (n: number) => void): Promise<T> {
    if (!this.worker) {
      const w = new Worker(new URL('./fusion.worker.ts', import.meta.url), { type: 'module' })
      w.onmessage = ({ data }) => {
        const p = this.waiting.get(data.id); if (!p) return
        if (data.progress !== undefined) { p.onProgress?.(data.progress); return }
        this.waiting.delete(data.id)
        if (data.error) p.rej(new Error(data.error)); else p.res(data.ok)
      }
      w.onerror = () => this.fail(new Error('Le calcul a échoué : image trop lourde pour ce navigateur ?'))
      this.worker = w
    }
    return new Promise((res, rej) => { const id = ++this.id; this.waiting.set(id, { res, rej, onProgress }); this.worker!.postMessage({ id, req }, transfer) })
  }
}

export const readImage = (f: File) => decodeFile(f).catch(() => { throw new Error(`« ${f.name} » est illisible : utilise un JPG, PNG ou WEBP.`) })
export const pixels = (i: ImageData) => ({ data: i.data, width: i.width, height: i.height })

/** Dessine la bonne qualité, puis la zone recollée. */
export function drawFinal(c: HTMLCanvasElement, a: ImageData, patch: Patch | null) {
  c.width = a.width; c.height = a.height
  const ctx = c.getContext('2d')!
  ctx.putImageData(a, 0, 0)
  if (patch) ctx.putImageData(new ImageData(patch.data, patch.width, patch.height), patch.x, patch.y)
}

export async function encode(c: HTMLCanvasElement, format: Format): Promise<Blob> {
  const blob = await new Promise<Blob | null>(res => c.toBlob(res, format === 'png' ? 'image/png' : 'image/jpeg', 0.97))
  if (!blob) throw new Error('Encodage impossible.')
  return blob
}

export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob), a = document.createElement('a')
  a.href = url; a.download = name; a.click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}

/** Fusion complète d'une paire, sans intervention (batch). empty : aucun changement trouvé. */
export async function fuse(w: FusionWorker, good: File, product: File, sens: number, fade: number): Promise<{ canvas: HTMLCanvasElement; empty: boolean }> {
  const [a, b] = await Promise.all([readImage(good), readImage(product)])
  await w.ask({ type: 'load', a: pixels(a), b: pixels(b) }, [b.data.buffer])
  const mask = await w.ask<Uint8Array>({ type: 'detect', threshold: thresholdOf(sens) }), empty = !mask.some(v => v)
  const patch = await w.ask<Patch | null>({ type: 'compose', mask, fade }, [mask.buffer])
  const canvas = document.createElement('canvas')
  drawFinal(canvas, a, patch)
  return { canvas, empty }
}
