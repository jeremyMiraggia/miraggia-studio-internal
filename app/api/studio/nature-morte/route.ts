/**
 * Nature Morte — génération de visuels still-life adaptatifs.
 *
 * Le prompt s'adapte selon les inputs présents :
 *   - Produits (obligatoire) : les articles à mettre en scène
 *   - Reference (optionnel) : image d'inspiration à réinterpréter
 *   - Decors (optionnel) : fond à utiliser
 *   - Model body + face (optionnel) : mannequin (parfois juste une partie visible)
 *   - Description (optionnel) : consignes texte
 */
import { NextResponse } from 'next/server'
import { put } from '@vercel/blob'
import sharp from 'sharp'
import { buildNatureMortePrompt, splitNatureMortePrompt } from '@/lib/natureMortePrompt'
import { imageFetch, imageProviderOf, withImageCost } from '@/lib/imageModel'

export const maxDuration = 300
export const runtime = 'nodejs'

/** Source d'image : File (multipart legacy) ou URL string (mode Blob, sans limite de taille) */
type ImgSrc = File | string

async function handlePOST(request: Request) {
  const provider = imageProviderOf(request)
  try {
    let products:    ImgSrc[] = []
    let references:  ImgSrc[] = []
    let decors:      ImgSrc | null = null
    let modelBody:   ImgSrc | null = null
    let modelFace:   ImgSrc | null = null
    let modelName    = ''
    let decorsName   = ''
    let description  = ''
    let ratio        = '3:4'
    let quality      = '2K'
    let sku          = 'Nature Morte'
    let customPrompt = ''

    const contentType = request.headers.get('content-type') ?? ''
    if (contentType.includes('application/json')) {
      // === MODE URLs (recommandé — pas de limite de taille) ===
      const body = await request.json()
      products    = (body.productUrls   ?? []) as string[]
      references  = (body.referenceUrls ?? []) as string[]
      decors      = (body.decorsUrl     ?? null) as string | null
      modelBody   = (body.modelBodyUrl  ?? null) as string | null
      modelFace   = (body.modelFaceUrl  ?? null) as string | null
      modelName   = body.modelName   ?? ''
      decorsName  = body.decorsName  ?? ''
      description = body.description ?? ''
      ratio       = body.ratio       ?? '3:4'
      quality     = body.quality     ?? '2K'
      sku         = body.sku         ?? 'Nature Morte'
      customPrompt = typeof body.prompt === 'string' ? body.prompt : ''
    } else {
      // === MODE multipart (legacy) ===
      const formData = await request.formData()
      products    = formData.getAll('products').filter((v): v is File => v instanceof File)
      references  = formData.getAll('references').filter((v): v is File => v instanceof File)
      const legacyRef = formData.get('reference') as File | null
      if (legacyRef) references.push(legacyRef)
      decors      = formData.get('decors')    as File | null
      modelBody   = formData.get('modelBody') as File | null
      modelFace   = formData.get('modelFace') as File | null
      modelName   = (formData.get('modelName')   as string | null) ?? ''
      decorsName  = (formData.get('decorsName')  as string | null) ?? ''
      description = (formData.get('description') as string | null) ?? ''
      ratio       = (formData.get('ratio')       as string | null) ?? '3:4'
      quality     = (formData.get('quality')     as string | null) ?? '2K'
      sku         = (formData.get('sku')         as string | null) ?? 'Nature Morte'
    }

    if (products.length === 0) {
      return NextResponse.json({ error: 'Au moins un produit requis (champ "products").' }, { status: 400 })
    }

    const apiKey = process.env.GEMINI_API_KEY
    if (!apiKey) return NextResponse.json({ error: 'GEMINI_API_KEY manquante.' }, { status: 500 })

    const debug: any = { steps: { present: {
      products: products.length,
      references: references.length,
      decors: !!decors,
      modelBody: !!modelBody,
      modelFace: !!modelFace,
      description: !!description,
    }}}

    // === Construction du prompt ADAPTATIF selon les inputs présents ===
    // Prompt modifié à la main dans l'onglet : il remplace entièrement celui-ci
    const custom = !!customPrompt.trim()
    const prompt = custom ? customPrompt : buildNatureMortePrompt({
      sku, nRefs: references.length, decors: !!decors, decorsName, model: !!(modelBody || modelFace), modelName, description,
    })
    const { intro, check } = splitNatureMortePrompt(prompt)

    // === Construction des parts (images étiquetées) ===
    const parts: any[] = [{ text: `[SESSION ${Date.now()}]\n${intro}` }]

    // References (inspiration) EN PREMIER (Gemini les ancre le plus)
    for (let i = 0; i < references.length; i++) {
      // Prompt modifié : étiquettes neutres, pour ne pas contredire ce qui a été écrit
      const label = custom
        ? `=== IMAGE DE RÉFÉRENCE${references.length > 1 ? ` ${i + 1}/${references.length}` : ''} ===`
        : references.length === 1
        ? `=== IMAGE DE RÉFÉRENCE (inspiration : mood, composition, ambiance à recréer) ===`
        : `=== RÉFÉRENCE D'INSPIRATION ${i + 1}/${references.length} (fais la synthèse de toutes les références pour l'ambiance) ===`
      parts.push({ text: label })
      parts.push(await toInlinePart(references[i]))
    }

    // Decors (fond)
    if (decors) {
      parts.push({ text: custom ? `=== DÉCOR ("${decorsName}") ===` : `=== DÉCOR IMPOSÉ ("${decorsName}") — fond pixel-perfect à préserver ===` })
      parts.push(await toInlinePart(decors))
    }

    // Model body
    if (modelBody) {
      parts.push({ text: `=== MANNEQUIN BODY ("${modelName}") — pour l'identité (peau, morphologie de base) ===` })
      parts.push(await toInlinePart(modelBody))
    }
    if (modelFace) {
      parts.push({ text: `=== MANNEQUIN FACE ("${modelName}") — visage exact ===` })
      parts.push(await toInlinePart(modelFace))
    }

    // Products
    parts.push({ text: `=== PRODUIT${products.length > 1 ? 'S' : ''} À METTRE EN SCÈNE (${products.length} article${products.length > 1 ? 's' : ''}) — leur identité doit être STRICTEMENT préservée (couleur, matière, coupe, coutures, détails, étiquette). ⚠ Leur échelle dans le packshot est irrelevant — adapte-la à la composition finale. ===` })
    for (const p of products) parts.push(await toInlinePart(p))

    // Contrôle final (absent si la personne l'a retiré du prompt)
    if (check) parts.push({ text: check })

    const imageSize = quality === '4K' ? '4K' : quality === '1K' ? '1K' : '2K'
    const geminiBody = JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        imageConfig: { aspectRatio: ratio, imageSize },
      },
      safetySettings: [
        { category: 'HARM_CATEGORY_HARASSMENT',        threshold: 'BLOCK_ONLY_HIGH' },
        { category: 'HARM_CATEGORY_HATE_SPEECH',       threshold: 'BLOCK_ONLY_HIGH' },
        { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
        { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' },
      ],
    })

    const geminiRes = await imageFetch(provider,
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-image-preview:generateContent?key=${apiKey}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: geminiBody },
    )
    const geminiData: any = await geminiRes.json().catch(() => null)
    if (!geminiRes.ok) {
      return NextResponse.json({ error: geminiData?.error?.message || `Gemini HTTP ${geminiRes.status}`, debug }, { status: geminiRes.status })
    }
    const geminiParts = geminiData?.candidates?.[0]?.content?.parts ?? []
    let b64: string | null = null
    let mime = 'image/png'
    for (const p of geminiParts) {
      if (p?.inlineData?.mimeType?.startsWith('image/')) {
        b64 = p.inlineData.data
        mime = p.inlineData.mimeType
        break
      }
    }
    if (!b64) return NextResponse.json({ error: 'Gemini sans image.', debug }, { status: 502 })

    const rawBuf = Buffer.from(b64, 'base64')

    // Compression JPEG q92 pour download rapide
    let finalBuf: Buffer = rawBuf
    let finalMime = mime
    try {
      finalBuf = await sharp(rawBuf).jpeg({ quality: 92, progressive: true, mozjpeg: true }).toBuffer()
      finalMime = 'image/jpeg'
    } catch { /* keep raw */ }

    // Upload Vercel Blob
    let imageUrl: string
    let blobError: string | undefined
    try {
      const ext = finalMime === 'image/png' ? 'png' : 'jpg'
      const path = `nature-morte/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
      const blob = await put(path, finalBuf, {
        access: 'public', contentType: finalMime, cacheControlMaxAge: 60,
        token: process.env.BLOB_READ_WRITE_TOKEN,
      })
      imageUrl = blob.url
    } catch (err: any) {
      imageUrl = `data:${finalMime};base64,${finalBuf.toString('base64')}`
      blobError = err?.message ?? String(err)
    }
    return NextResponse.json({ imageUrl, debug, blobError })
  } catch (error: any) {
    return NextResponse.json({ error: error?.message ?? 'Erreur inconnue', stack: error?.stack?.slice(0, 800) }, { status: 500 })
  }
}

/** Formats supportés nativement par Gemini Image. */
const GEMINI_SUPPORTED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'])

/**
 * Convertit une source (File multipart OU URL Vercel Blob) en inline part Gemini.
 * Si le format n'est pas supporté par Gemini (TIFF, BMP, GIF...), conversion
 * JPEG automatique via sharp.
 */
async function toInlinePart(src: File | string) {
  let buf: Buffer
  let mime: string
  if (typeof src === 'string') {
    const res = await fetch(src)
    if (!res.ok) throw new Error(`Fetch image URL failed (${res.status}) : ${src.slice(0, 80)}`)
    mime = res.headers.get('content-type') ?? 'image/jpeg'
    buf = Buffer.from(new Uint8Array(await res.arrayBuffer()))
  } else {
    mime = src.type || 'image/jpeg'
    buf = Buffer.from(new Uint8Array(await src.arrayBuffer()))
  }

  // Conversion JPEG si format non supporté par Gemini (TIFF, BMP, AVIF, octet-stream...)
  if (!GEMINI_SUPPORTED_MIMES.has(mime)) {
    try {
      buf = await sharp(buf).jpeg({ quality: 88 }).toBuffer()
      mime = 'image/jpeg'
    } catch (e) {
      console.warn(`[nature-morte] conversion JPEG échouée pour mime=${mime}, envoi tel quel`, e)
    }
  }

  return { inlineData: { mimeType: mime, data: buf.toString('base64') } }
}

// Coût réel des générations renvoyé en en-tête x-image-cost
export const POST = withImageCost(handlePOST)
