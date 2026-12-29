/** Fait tourner lib/fusion.ts et lib/fusionPairs.ts hors du fil principal : l'onglet reste fluide pendant le calcul. */
import { align, compose, detect, prepare, warp, type Pixels, type Prepared } from './fusion'
import { pairUp, type Signature } from './fusionPairs'

export type FusionRequest =
  | { type: 'load'; a: Pixels; b: Pixels }
  | { type: 'detect'; threshold: number }
  | { type: 'compose'; mask: Uint8Array; fade: number }
  | { type: 'pair'; good: Signature[]; product: Signature[] }

const post = (msg: unknown, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transfer)
let state: { a: Pixels; warped: Uint8ClampedArray<ArrayBuffer>; prep: Prepared } | null = null

self.onmessage = async (e: MessageEvent<{ id: number; req: FusionRequest }>) => {
  const { id, req } = e.data
  try {
    if (req.type === 'pair') {
      post({ id, ok: await pairUp(req.good, req.product, progress => post({ id, progress })) })
    } else if (req.type === 'load') {
      state = null
      const { map, match } = align(req.a, req.b)
      if (match < 0.5) throw new Error('Les deux images ne se superposent pas : il faut le même visuel (même pose, même cadrage), avec seulement le produit corrigé.')
      const warped = warp(req.a, req.b, map), prep = prepare(req.a, warped)
      state = { a: req.a, warped, prep }
      const copy = warped.slice()
      post({ id, ok: { w: prep.w, h: prep.h, warped: copy } }, [copy.buffer])
    } else {
      if (!state) throw new Error('Images non chargées.')
      if (req.type === 'detect') { const mask = detect(state.prep, req.threshold); post({ id, ok: mask }, [mask.buffer]) }
      else { const patch = compose(state.a, state.warped, state.prep, req.mask, req.fade); post({ id, ok: patch }, patch ? [patch.data.buffer] : []) }
    }
  } catch (err: any) { post({ id, error: err?.message ?? String(err) }) }
}
