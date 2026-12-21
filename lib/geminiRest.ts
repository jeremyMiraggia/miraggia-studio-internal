/** Appels Gemini côté serveur, communs aux routes logo-batch et face-fix. */
import { put } from '@vercel/blob'

const PRICE = { in: 2e-6, textOut: 12e-6, imageOut: 120e-6 } // USD / token

export async function asPart(url: string, name: string) {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`Image inaccessible (${r.status}) : ${name}`)
  const mime = r.headers.get('content-type')?.split(';')[0] || 'image/jpeg'
  return { inlineData: { mimeType: mime, data: Buffer.from(await r.arrayBuffer()).toString('base64') } }
}

export async function gemini(model: string, apiKey: string, body: unknown) {
  let last = ''
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 150_000)
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }, body: JSON.stringify(body), signal: ctl.signal,
      })
      const data = await res.json().catch(() => null) as any
      if (res.ok) return data
      last = data?.error?.message ?? `HTTP ${res.status}`
      if (res.status === 400 || res.status === 403 || res.status === 404) break // inutile de réessayer
    } catch (e: any) {
      last = e?.name === 'AbortError' ? 'Gemini ne répond pas (timeout 150 s)' : (e?.message ?? String(e))
    } finally { clearTimeout(timer) }
    await new Promise(r => setTimeout(r, 2000 * (attempt + 1)))
  }
  throw new Error(`Gemini (${model}) : ${last}`)
}

export const costOf = (u: any, imageOut: boolean) => !u ? 0 :
  (u.promptTokenCount ?? 0) * PRICE.in + (u.candidatesTokenCount ?? 0) * (imageOut ? PRICE.imageOut : PRICE.textOut) + (u.thoughtsTokenCount ?? 0) * PRICE.textOut

/** Image de la réponse → Vercel Blob (data URL si Blob échoue). */
export async function saveImage(data: any, folder: string): Promise<{ image: string } | { error: string }> {
  const part = (data?.candidates?.[0]?.content?.parts ?? []).find((p: any) => p.inlineData || p.inline_data)
  const img = part?.inlineData ?? part?.inline_data
  if (!img?.data) {
    const why = data?.candidates?.[0]?.finishReason ?? data?.promptFeedback?.blockReason ?? 'réponse sans image'
    return { error: `Gemini n'a pas renvoyé d'image (${why}).` }
  }
  const mime = img.mimeType ?? img.mime_type ?? 'image/png'
  try {
    const b = await put(`${folder}/${Date.now()}.${mime.includes('jpeg') ? 'jpg' : 'png'}`, Buffer.from(img.data, 'base64'), { access: 'public', contentType: mime, addRandomSuffix: true, token: process.env.BLOB_READ_WRITE_TOKEN })
    return { image: b.url }
  } catch {
    return { image: `data:${mime};base64,${img.data}` }
  }
}
