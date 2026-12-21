/**
 * 🙂 Repasse Visage — retouche des visages d'un visuel d'après des photos de visage en gros plan.
 *
 *   { action: 'match', visualUrl, refUrls }     → { faces: [{ box: [x0,y0,x1,y1] 0-1, person, description }], refs: [personne de chaque photo], cost }
 *       Gemini (texte) trouve les visages, regroupe les photos d'une même personne et relie les deux. person 0 = aucune photo.
 *   { action: 'edit', cropUrl, refUrls, size, model } → { image, cost }
 *       Gemini Image refait le visage au centre du recadrage. Recadrage et recollage se font côté navigateur.
 */
import { NextResponse } from 'next/server'
import { asPart, costOf, gemini, saveImage } from '@/lib/geminiRest'

export const maxDuration = 300
export const runtime = 'nodejs'

const MATCH_MODEL = process.env.GEMINI_LOGO_LOCATE_MODEL || 'gemini-3.1-pro-preview'
const PRO_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-3-pro-image-preview'
const NB3_MODEL = process.env.GEMINI_NB3_MODEL || 'gemini-nano-banana-3'
const MAX_REFS = 12

const matchPrompt = (n: number) =>
  `The first image is a fashion photo. The ${n} following image(s), numbered 1 to ${n}, are close-up face photos of the models who posed for it. ` +
  'The faces in the fashion photo may be small, soft or badly rendered.\n' +
  '1. Group the close-ups: give the same person number (1, 2, 3...) to close-ups that show the same model.\n' +
  '2. Find every visible human face in the fashion photo (front, three-quarter or profile; ignore people seen from behind, prints and posters).\n' +
  '3. For each face, give the person number of the matching model, comparing face, hair, skin tone, age and beard. ' +
  'Two different faces cannot be the same person. Use 0 when no close-up matches.\n' +
  'Return JSON only: {"references":[person number of close-up 1, of close-up 2, ...],' +
  '"faces":[{"box_2d":[ymin,xmin,ymax,xmax],"person":1,"description":"short description in French, e.g. femme brune à gauche"}]} ' +
  'with coordinates normalized 0-1000. Each box is tight around the face: hairline to chin, ear to ear, without the hair volume.'

const editPrompt = (n: number) =>
  'Image 1 is a crop of a fashion photo. The face in its center is badly rendered. ' +
  `${n > 1 ? `Images 2 to ${n + 1} are` : 'Image 2 is a'} high quality close-up photo${n > 1 ? 's' : ''} of the real model who posed. ` +
  'Retouch ONLY the central face in image 1 so that it is recognizably this exact person: same facial features, eyes, eyebrows, nose, mouth, ' +
  'jawline, skin tone, marks, freckles and facial hair, with natural, realistic skin texture and sharp eyes. ' +
  'Keep from image 1: head position, size, tilt and angle, gaze direction, expression, hairstyle, lighting direction, shadows, ' +
  'color balance, depth of field and photo grain, and anything in front of the face (hand, hair, glasses, hat). ' +
  'Do not beautify, slim or change the age. Do not copy the pose, light or background of the close-ups. ' +
  'Everything else in image 1 must stay identical, including any other person, clothes, background, framing and scale.'

const SAFETY = ['HARASSMENT', 'HATE_SPEECH', 'SEXUALLY_EXPLICIT', 'DANGEROUS_CONTENT'].map(c => ({ category: `HARM_CATEGORY_${c}`, threshold: 'BLOCK_ONLY_HIGH' }))

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}))
    const apiKey = process.env.GEMINI_API_KEY
    if (!apiKey) return NextResponse.json({ error: 'GEMINI_API_KEY manquante côté serveur.' }, { status: 500 })
    const isUrl = (u: unknown): u is string => typeof u === 'string' && /^(https?:|data:)/.test(u)
    const refUrls: string[] = Array.isArray(body.refUrls) ? body.refUrls.filter(isUrl).slice(0, MAX_REFS) : []
    if (!refUrls.length) return NextResponse.json({ error: 'Aucune photo de visage.' }, { status: 400 })

    if (body.action === 'match') {
      if (!isUrl(body.visualUrl)) return NextResponse.json({ error: 'visualUrl manquant.' }, { status: 400 })
      const [visual, ...refs] = await Promise.all([asPart(body.visualUrl, 'visuel'), ...refUrls.map((u, i) => asPart(u, `visage ${i + 1}`))])
      const data = await gemini(MATCH_MODEL, apiKey, {
        contents: [{ parts: [{ text: matchPrompt(refs.length) }, visual, ...refs.flatMap((r, i) => [{ text: `Close-up ${i + 1}:` }, r])] }],
        generationConfig: { responseMimeType: 'application/json' }, safetySettings: SAFETY,
      })
      const cost = costOf(data?.usageMetadata, false)
      const txt = (data?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('').replace(/```(?:json)?/gi, '').trim()
      let j: any
      try { j = JSON.parse(txt) } catch { return NextResponse.json({ error: 'Réponse de détection illisible, relance la détection.', cost }, { status: 502 }) }
      if (Array.isArray(j)) j = j[0]
      const person = (v: unknown) => { const n = Math.round(Number(v)); return n >= 1 && n <= refs.length ? n : 0 }
      const groups = refs.map((_, i) => person(j?.references?.[i]) || i + 1)
      const faces = (Array.isArray(j?.faces) ? j.faces : []).flatMap((f: any) => {
        const b = f?.box_2d
        if (!Array.isArray(b) || b.length !== 4 || !b.every((v: unknown) => Number.isFinite(Number(v)))) return []
        const [y0, x0, y1, x1] = b.map((v: unknown) => Math.min(1000, Math.max(0, Number(v))) / 1000)
        const who = person(f.person)
        return x1 > x0 && y1 > y0 ? [{ box: [x0, y0, x1, y1], person: groups.includes(who) ? who : 0, description: String(f.description ?? '') }] : []
      })
      return NextResponse.json({ faces, refs: groups, cost })
    }

    if (body.action === 'edit') {
      if (!isUrl(body.cropUrl)) return NextResponse.json({ error: 'cropUrl manquant.' }, { status: 400 })
      const model = body.model === 'pro' ? PRO_MODEL : NB3_MODEL
      const imageSize = ['1K', '2K', '4K'].includes(body.size) ? body.size : '1K'
      const parts = await Promise.all([asPart(body.cropUrl, 'recadrage'), ...refUrls.map((u, i) => asPart(u, `visage ${i + 1}`))])
      const data = await gemini(model, apiKey, {
        contents: [{ parts: [{ text: editPrompt(refUrls.length) }, ...parts] }],
        generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '1:1', imageSize } }, safetySettings: SAFETY,
      })
      const cost = costOf(data?.usageMetadata, true)
      const out = await saveImage(data, 'face-fix')
      if ('error' in out) return NextResponse.json({ error: out.error, cost }, { status: 502 })
      return NextResponse.json({ image: out.image, cost, model })
    }

    return NextResponse.json({ error: 'action inconnue (match | edit).' }, { status: 400 })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? 'Erreur inconnue' }, { status: 500 })
  }
}
