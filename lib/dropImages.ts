/** Dépôt d'images ou de dossiers (sous-dossiers compris) : partagé par les onglets Grain et Couleur. */
const IMAGE_RE = /\.(jpe?g|png|webp|avif|bmp)$/i

export const isImage = (f: File) => !f.name.startsWith('.') && (IMAGE_RE.test(f.name) || (f.type.startsWith('image/') && f.type !== 'image/gif'))

/** Parcourt un drop (fichiers et/ou dossiers, récursif). webkitGetAsEntry doit être appelé avant tout await. */
export async function filesFromDrop(dt: DataTransfer): Promise<{ file: File; path: string }[]> {
  const entries = Array.from(dt.items).map(i => i.webkitGetAsEntry?.()).filter(Boolean) as any[]
  if (!entries.length) return Array.from(dt.files).map(f => ({ file: f, path: f.name }))
  const out: { file: File; path: string }[] = []
  const walk = async (entry: any, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const f: File = await new Promise((res, rej) => entry.file(res, rej))
      out.push({ file: f, path: prefix + f.name })
    } else if (entry.isDirectory) {
      const reader = entry.createReader()
      for (;;) {
        const batch: any[] = await new Promise((res, rej) => reader.readEntries(res, rej))
        if (!batch.length) break
        for (const e of batch) await walk(e, `${prefix}${entry.name}/`)
      }
    }
  }
  for (const e of entries) await walk(e, '')
  return out
}
