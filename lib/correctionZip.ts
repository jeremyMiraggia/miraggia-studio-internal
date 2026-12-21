/**
 * ZIP de corrections (export des revues client de app.miraggia.com, ou tout ZIP rangé pareil) :
 *   *.xlsx                              → l'Excel des remarques
 *   1_VISUELS/<visuel>.jpg              → photos à retoucher
 *   2_PACKSHOTS/<visuel>/front_01.jpg   → packshots du visuel
 *   3_PIECES_JOINTES/<visuel>/1_….jpg   → images jointes par le client à ses retours
 * Les dossiers sont reconnus à leur nom ; toute autre image compte comme une photo à retoucher.
 */
import { readZipIndex, extractEntry } from '@/lib/notion/zipReader'
import { toWebImage } from '@/lib/notion/parsePackExport'

export type CorrectionZip = {
  xlsx?: File
  visuals: Map<string, File>    // chemin dans le ZIP → photo
  packshots: Map<string, File[]> // nom du sous-dossier → images
  attachments: Map<string, File[]>
  ignored: string[]             // fichiers inutilisables (PDF, vidéo, image hors sous-dossier…)
}

const IMG = /\.(jpe?g|png|webp|heic|heif)$/i
const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
const isAttachments = (dir: string) => /^(\d+[\s_.-]*)?pieces?[\s_-]*jointes?$/.test(plain(dir))
const isPackshots = (dir: string) => /^(\d+[\s_.-]*)?pack(shot)?s?$/.test(plain(dir))

export async function openCorrectionZip(zip: File): Promise<CorrectionZip> {
  const index = await readZipIndex(zip)
  const out: CorrectionZip = { visuals: new Map(), packshots: new Map(), attachments: new Map(), ignored: [] }
  const paths = [...index.keys()]
    .filter(p => !p.split('/').some(s => s === '__MACOSX' || s.startsWith('.') || s.startsWith('~$')) && !/(^|\/)(thumbs\.db|desktop\.ini)$/i.test(p))
    .sort((a, b) => a.localeCompare(b, 'fr', { numeric: true }))
  const read = async (p: string) => new File([await extractEntry(zip, index.get(p)!)], p.slice(p.lastIndexOf('/') + 1))

  // L'Excel le plus près de la racine
  const xlsx = paths.filter(p => /\.xlsx$/i.test(p)).sort((a, b) => a.split('/').length - b.split('/').length)
  if (xlsx[0]) out.xlsx = await read(xlsx[0])
  out.ignored.push(...xlsx.slice(1))

  for (const p of paths) {
    if (/\.xlsx$/i.test(p)) continue
    if (!IMG.test(p)) { out.ignored.push(p); continue }
    const dirs = p.split('/').slice(0, -1)
    const at = dirs.findIndex(d => isAttachments(d) || isPackshots(d))
    if (at < 0) { out.visuals.set(p, await toWebImage(await read(p))); continue }
    const folder = dirs[at + 1]
    if (!folder) { out.ignored.push(p); continue }
    const map = isAttachments(dirs[at]) ? out.attachments : out.packshots
    map.set(folder, [...(map.get(folder) ?? []), await toWebImage(await read(p))])
  }
  return out
}
