'use client'
/**
 * Lecture d'un « dossier de dossiers » déposé ou choisi dans le navigateur (onglets Logo BATCH, Ghost F&S BATCH).
 * Chaque sous-dossier contenant des images devient une entrée { name, dir?, files }.
 * `dir` (File System Access API, Chrome / Edge) permet d'écrire les résultats dans le sous-dossier.
 */
export const IMG_RE = /\.(jpe?g|png|webp)$/i
export type Folder = { name: string; dir?: FileSystemDirectoryHandle; files: File[] }

export async function readHandle(dir: FileSystemDirectoryHandle, path: string, acc: Folder[]) {
  const files: File[] = []
  for await (const h of (dir as any).values() as AsyncIterable<FileSystemHandle>) {
    if (h.kind === 'file' && IMG_RE.test(h.name)) files.push(await (h as FileSystemFileHandle).getFile())
    else if (h.kind === 'directory') await readHandle(h as FileSystemDirectoryHandle, path ? `${path}/${h.name}` : h.name, acc)
  }
  if (files.length) acc.push({ name: path || dir.name, dir, files })
}

const entryFile = (e: any) => new Promise<File>((res, rej) => e.file(res, rej))
const entryList = (e: any) => new Promise<any[]>((res, rej) => {
  const r = e.createReader(), all: any[] = []
  const next = () => r.readEntries((b: any[]) => (b.length ? (all.push(...b), next()) : res(all)), rej)
  next()
})
export async function readEntry(dir: any, path: string, acc: Folder[]) {
  const files: File[] = []
  for (const e of await entryList(dir)) {
    if (e.isFile && IMG_RE.test(e.name)) files.push(await entryFile(e))
    else if (e.isDirectory) await readEntry(e, path ? `${path}/${e.name}` : e.name, acc)
  }
  if (files.length) acc.push({ name: path || dir.name, files })
}

/**
 * Dossiers d'un drop. À appeler DIRECTEMENT dans le gestionnaire onDrop : les items sont capturés de façon synchrone
 * (sinon le navigateur les vide). Renvoie aussi les dossiers racines accessibles en écriture.
 */
export function foldersFromDrop(e: React.DragEvent): Promise<{ folders: Folder[]; roots: FileSystemDirectoryHandle[] }> {
  const items = Array.from(e.dataTransfer.items).filter(i => i.kind === 'file')
  const handles = items.map(i => ((i as any).getAsFileSystemHandle ? (i as any).getAsFileSystemHandle() as Promise<FileSystemHandle | null> : null))
  const entries = items.map(i => i.webkitGetAsEntry?.())
  return (async () => {
    const folders: Folder[] = [], roots: FileSystemDirectoryHandle[] = []
    for (let k = 0; k < items.length; k++) {
      const h = await handles[k]?.catch(() => null)
      if (h?.kind === 'directory') { roots.push(h as FileSystemDirectoryHandle); await readHandle(h as FileSystemDirectoryHandle, '', folders) }
      else if (entries[k]?.isDirectory) await readEntry(entries[k], '', folders)
    }
    return { folders, roots }
  })()
}

/** Sélecteur de dossier (Chrome / Edge), en lecture-écriture. */
export async function pickFolders(): Promise<{ folders: Folder[]; roots: FileSystemDirectoryHandle[] }> {
  const dir: FileSystemDirectoryHandle = await (window as any).showDirectoryPicker({ mode: 'readwrite' })
  const folders: Folder[] = []
  await readHandle(dir, '', folders)
  return { folders, roots: [dir] }
}

/** Demande l'écriture sur les dossiers racines ; true si tout est accordé. */
export async function requestWrite(roots: FileSystemDirectoryHandle[]) {
  if (!roots.length) return false
  const states = await Promise.all(roots.map(r => (r as any).requestPermission?.({ mode: 'readwrite' }).catch(() => 'denied')))
  return states.every(s => s === 'granted')
}

/** Nom libre dans le dossier : base.ext, base_2.ext, base_3.ext… (jamais d'écrasement). `taken` = noms déjà réservés. */
export async function freeName(dir: FileSystemDirectoryHandle | undefined, base: string, ext: string, taken: Set<string> = new Set()) {
  for (let n = 1; ; n++) {
    const name = n === 1 ? `${base}.${ext}` : `${base}_${n}.${ext}`
    if (taken.has(name)) continue
    if (!dir) return name
    try { await dir.getFileHandle(name) } catch { return name }
  }
}

export async function writeFile(dir: FileSystemDirectoryHandle, name: string, blob: Blob) {
  const fh = await dir.getFileHandle(name, { create: true })
  const w = await (fh as any).createWritable(); await w.write(blob); await w.close()
}
