/**
 * Lecture minimale d'un .xlsx dans le navigateur (JSZip + DOMParser) : valeurs texte
 * de la 1re feuille + couleur de remplissage de chaque cellule (pour repérer le surlignage).
 */
import JSZip from 'jszip'

export type XlsxCell = { value: string; fill?: string } // fill = RRGGBB (sans alpha) si remplissage plein
export type XlsxSheet = { name: string; rows: XlsxCell[][] }

const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
// Palette Excel « indexed » (les plus courantes)
const INDEXED: Record<number, string> = { 2: 'FFFFFF', 5: 'FFFF00', 13: 'FFFF00', 43: 'FFFF99', 51: 'FFCC00', 26: 'FFFFCC' }

const parse = (xml: string) => new DOMParser().parseFromString(xml, 'application/xml')
const els = (n: Document | Element, tag: string) => Array.from(n.getElementsByTagName(tag))
const textOf = (n: Element) => els(n, 't').map(t => t.textContent ?? '').join('')

const colIndex = (ref: string) => {
  const letters = ref.replace(/\d+/g, '')
  let n = 0
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

/** Toutes les feuilles du classeur, dans l'ordre des onglets. */
export async function readXlsx(file: File | Blob): Promise<XlsxSheet[]> {
  const zip = await JSZip.loadAsync(file)
  const read = async (p: string) => (await zip.file(p)?.async('string')) ?? ''

  const wb = parse(await read('xl/workbook.xml'))
  const sheetEls = els(wb, 'sheet')
  if (!sheetEls.length) throw new Error('Classeur vide.')
  const rels = els(parse(await read('xl/_rels/workbook.xml.rels')), 'Relationship')

  const shared = els(parse(await read('xl/sharedStrings.xml')), 'si').map(textOf)

  // Styles → couleur de remplissage par index de style
  const styles = parse(await read('xl/styles.xml'))
  const fillsEl = els(styles, 'fills')[0]
  const fills = (fillsEl ? els(fillsEl, 'fill') : []).map(f => {
    const pf = els(f, 'patternFill')[0]
    if (!pf || (pf.getAttribute('patternType') ?? 'none') === 'none') return undefined
    const fg = els(pf, 'fgColor')[0]
    if (!fg) return undefined
    const rgb = fg.getAttribute('rgb')
    if (rgb) return rgb.slice(-6).toUpperCase()
    const idx = fg.getAttribute('indexed')
    if (idx != null) return INDEXED[Number(idx)]
    return fg.getAttribute('theme') != null ? `theme${fg.getAttribute('theme')}` : undefined
  })
  const cellXfs = els(styles, 'cellXfs')[0]
  const xfFill = cellXfs ? els(cellXfs, 'xf').map(x => fills[Number(x.getAttribute('fillId') ?? 0)]) : []

  const out: XlsxSheet[] = []
  for (const [i, sheetEl] of sheetEls.entries()) {
    const rid = sheetEl.getAttributeNS(NS_R, 'id') ?? sheetEl.getAttribute('r:id')
    const target = rels.find(r => r.getAttribute('Id') === rid)?.getAttribute('Target') ?? `worksheets/sheet${i + 1}.xml`
    const sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`
    const sheet = parse(await read(sheetPath))
    const rows: XlsxCell[][] = []
    for (const row of els(sheet, 'row')) {
      const r = Number(row.getAttribute('r') ?? rows.length + 1) - 1
      const cells: XlsxCell[] = []
      for (const c of els(row, 'c')) {
        const ci = colIndex(c.getAttribute('r') ?? 'A1')
        const t = c.getAttribute('t')
        const v = els(c, 'v')[0]?.textContent ?? ''
        const value = t === 's' ? (shared[Number(v)] ?? '') : t === 'inlineStr' ? textOf(c) : v
        cells[ci] = { value: value.trim(), fill: xfFill[Number(c.getAttribute('s') ?? 0)] }
      }
      rows[r] = Array.from(cells, x => x ?? { value: '' })
    }
    out.push({ name: sheetEl.getAttribute('name') ?? `Feuille ${i + 1}`, rows: Array.from(rows, x => x ?? []) })
  }
  return out
}

/** Jaune (surligneur) : rouge et vert forts, bleu faible. */
export function isYellow(fill?: string) {
  if (!fill || !/^[0-9A-F]{6}$/.test(fill)) return false
  const r = parseInt(fill.slice(0, 2), 16), g = parseInt(fill.slice(2, 4), 16), b = parseInt(fill.slice(4, 6), 16)
  return r > 200 && g > 180 && b < 140
}

export type XlsxImage = { sheet: string; row: number; col: number; name: string; blob: Blob } // row / col : base 0

/** Images posées sur les feuilles (dessins ancrés à une cellule), avec la cellule d'ancrage (coin haut gauche). */
export async function readXlsxImages(file: File | Blob): Promise<XlsxImage[]> {
  const zip = await JSZip.loadAsync(file)
  const read = async (p: string) => (await zip.file(p)?.async('string')) ?? ''
  const resolve = (base: string, target: string) => {
    if (target.startsWith('/')) return target.slice(1)
    const parts = base.split('/').slice(0, -1)
    for (const seg of target.split('/')) { if (seg === '..') parts.pop(); else if (seg !== '.') parts.push(seg) }
    return parts.join('/')
  }
  const relsOf = async (path: string) => {
    const relPath = path.replace(/([^/]+)$/, '_rels/$1.rels')
    return els(parse(await read(relPath)), 'Relationship').map(r => ({ id: r.getAttribute('Id') ?? '', target: resolve(path, r.getAttribute('Target') ?? ''), type: r.getAttribute('Type') ?? '' }))
  }
  const wb = parse(await read('xl/workbook.xml'))
  const wbRels = await relsOf('xl/workbook.xml')
  const out: XlsxImage[] = []
  for (const [i, sheetEl] of els(wb, 'sheet').entries()) {
    const rid = sheetEl.getAttributeNS(NS_R, 'id') ?? sheetEl.getAttribute('r:id')
    const sheetPath = wbRels.find(r => r.id === rid)?.target ?? `xl/worksheets/sheet${i + 1}.xml`
    const name = sheetEl.getAttribute('name') ?? `Feuille ${i + 1}`
    for (const dr of (await relsOf(sheetPath)).filter(r => /\/drawing$/.test(r.type))) {
      const doc = parse(await read(dr.target))
      const media = await relsOf(dr.target)
      const anchors = [...els(doc, 'xdr:twoCellAnchor'), ...els(doc, 'xdr:oneCellAnchor'), ...els(doc, 'twoCellAnchor'), ...els(doc, 'oneCellAnchor')]
      for (const a of anchors) {
        const from = els(a, 'xdr:from')[0] ?? els(a, 'from')[0]
        const blip = els(a, 'a:blip')[0] ?? els(a, 'blip')[0]
        if (!from || !blip) continue
        const embed = blip.getAttributeNS(NS_R, 'embed') ?? blip.getAttribute('r:embed')
        const target = media.find(m => m.id === embed)?.target
        const f = target ? zip.file(target) : null
        if (!f) continue
        const num = (tag: string) => Number((els(from, `xdr:${tag}`)[0] ?? els(from, tag)[0])?.textContent ?? 0)
        const ext = target!.split('.').pop()!.toLowerCase()
        const blob = new Blob([await f.async('arraybuffer')], { type: ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg' })
        out.push({ sheet: name, row: num('row'), col: num('col'), name: target!.split('/').pop()!, blob })
      }
    }
  }
  return out
}
