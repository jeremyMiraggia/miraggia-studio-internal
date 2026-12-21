/**
 * 🏷 Logo — mode BATCH : correction des logos par Gemini, dossier par dossier.
 *
 * Entrée JSON (images en URL Vercel Blob, envoyées par le navigateur) :
 *   { action: 'locate', visualUrl, refUrl } → { box: [x0,y0,x1,y1] normalisés 0-1, description, cost }
 *       Gemini (texte) retrouve sur le visuel l'emplacement du logo montré en gros plan.
 *   { action: 'edit', cropUrl, refUrl }     → { image: URL ou data URL, cost }
 *       Gemini Pro Image redessine le logo au centre du recadrage d'après la photo du vrai logo.
 * Le recadrage, le recollage (zone du logo seulement) et l'écriture des fichiers se font côté navigateur.
 */
import { NextResponse } from 'next/server'
import { asPart, costOf, gemini, saveImage } from '@/lib/geminiRest'

export const maxDuration = 300
export const runtime = 'nodejs'

const LOCATE_MODEL = process.env.GEMINI_LOGO_LOCATE_MODEL || 'gemini-3.1-pro-preview'
const EDIT_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-3-pro-image-preview'

const LOCATE_PROMPT =
  'Image 1 is a fashion photo. Image 2 is a close-up photo of one real logo/label of the garment ' +
  '(an embroidered logo, a print or a sewn label). Find in image 1 the place where this same logo/label appears ' +
  '(it may be badly rendered, garbled or tiny). Return JSON only, as an array with one object per occurrence: ' +
  '[{"box_2d":[ymin,xmin,ymax,xmax], "description":"..."}] with coordinates normalized 0-1000, ' +
  'box tight around the logo/label only. If it is not visible at all, return [].'

/**
 * Lit les boîtes renvoyées par Gemini, quel que soit le format : un objet, un tableau, plusieurs objets à la suite
 * (cas d'un logo présent plusieurs fois), avec ou sans bloc ```json.
 */
function parseBoxes(txt: string): { box: number[]; description: string }[] {
  const clean = txt.replace(/```(?:json)?/gi, '').trim()
  let objs: any[] = []
  try { const j = JSON.parse(clean); objs = Array.isArray(j) ? j : [j] } catch {
    // objets JSON successifs : on découpe aux accolades équilibrées
    let depth = 0, start = -1, inStr = false
    for (let i = 0; i < clean.length; i++) {
      const c = clean[i]
      if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue }
      if (c === '"') inStr = true
      else if (c === '{') { if (depth++ === 0) start = i }
      else if (c === '}' && depth > 0 && --depth === 0) { try { objs.push(JSON.parse(clean.slice(start, i + 1))) } catch { /* ignoré */ } }
    }
  }
  const out: { box: number[]; description: string }[] = []
  for (const o of objs) {
    const b = o?.box_2d
    const list = Array.isArray(b?.[0]) ? b : [b] // box_2d peut contenir plusieurs boîtes
    for (const x of list) if (Array.isArray(x) && x.length === 4 && x.every((v: unknown) => Number.isFinite(Number(v)))) {
      const [y0, x0, y1, x1] = x.map((v: number) => Math.min(1000, Math.max(0, Number(v))) / 1000)
      if (x1 > x0 && y1 > y0) out.push({ box: [x0, y0, x1, y1], description: String(o.description ?? '') })
    }
  }
  return out
}

const EDIT_PROMPT =
  'Image 1 is a close-up crop of a garment worn by a model. In its center there is a logo or label that is ' +
  'badly rendered (garbled text, wrong shape). Image 2 is a photo of the real logo/label. ' +
  'Redraw ONLY that logo/label in image 1 so it matches image 2 exactly: same text, spelling, letter shapes, ' +
  'symbol, colors and material (embroidery thread, print, or rubber/woven label). Keep the logo at the same position, ' +
  'size, angle and perspective as the existing one in image 1, scaled to fit. Keep the lighting and sharpness ' +
  'consistent with image 1. Do not change anything else: same fabric, folds, skin, background, framing.'

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}))
    const apiKey = process.env.GEMINI_API_KEY
    if (!apiKey) return NextResponse.json({ error: 'GEMINI_API_KEY manquante côté serveur.' }, { status: 500 })
    const isUrl = (k: string) => typeof body[k] === 'string' && /^(https?:|data:)/.test(body[k])

    if (body.action === 'locate') {
      if (!isUrl('visualUrl') || !isUrl('refUrl')) return NextResponse.json({ error: 'visualUrl / refUrl manquant.' }, { status: 400 })
      const [visual, ref] = await Promise.all([asPart(body.visualUrl, 'visuel'), asPart(body.refUrl, 'logo')])
      const data = await gemini(LOCATE_MODEL, apiKey, {
        contents: [{ parts: [{ text: LOCATE_PROMPT }, visual, ref] }],
        generationConfig: { responseMimeType: 'application/json' },
      })
      const txt = (data?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('')
      const found = parseBoxes(txt)
      if (!found.length) return NextResponse.json({ error: 'Logo introuvable sur le visuel.', cost: costOf(data?.usageMetadata, false) }, { status: 422 })
      return NextResponse.json({ box: found[0].box, boxes: found.map(f => f.box), description: found[0].description, cost: costOf(data?.usageMetadata, false) })
    }

    if (body.action === 'edit') {
      if (!isUrl('cropUrl') || !isUrl('refUrl')) return NextResponse.json({ error: 'cropUrl / refUrl manquant.' }, { status: 400 })
      const [crop, ref] = await Promise.all([asPart(body.cropUrl, 'recadrage'), asPart(body.refUrl, 'logo')])
      const data = await gemini(EDIT_MODEL, apiKey, {
        contents: [{ parts: [{ text: EDIT_PROMPT }, crop, ref] }],
        generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '1:1' } },
      })
      const cost = costOf(data?.usageMetadata, true)
      const out = await saveImage(data, 'logo-batch')
      if ('error' in out) return NextResponse.json({ error: out.error, cost }, { status: 502 })
      return NextResponse.json({ image: out.image, cost, model: EDIT_MODEL })
    }

    return NextResponse.json({ error: 'action inconnue (locate | edit).' }, { status: 400 })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? 'Erreur inconnue' }, { status: 500 })
  }
}
