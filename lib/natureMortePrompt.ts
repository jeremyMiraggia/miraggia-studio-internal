/**
 * Prompt de l'onglet Nature Morte, partagé par le serveur (envoi) et l'onglet (affichage, modification).
 * Le contrôle final part après les images ; dans le texte affiché, il est à la fin.
 */
export type NatureMortePromptInput = {
  sku: string
  nRefs: number          // images d'inspiration
  decors: boolean
  decorsName: string
  model: boolean         // au moins une photo de mannequin
  modelName: string
  description: string
}

const CHECK_MARK = '⚠ SELF-CHECK final'

export function buildNatureMortePrompt({ sku, nRefs, decors, decorsName, model, modelName, description }: NatureMortePromptInput): string {
  const intro: string[] = [
    `Créer un visuel NATURE MORTE (still life) éditorial pour un catalogue mode / e-commerce.`,
    `SKU : "${sku}".`,
    ``,
    `⚠ COMPOSITION NATURE MORTE : les produits sont mis en scène de manière esthétique et éditoriale, ` +
    `pas juste posés à plat. Composition travaillée, lumière soignée, ambiance premium. ` +
    `Ce n'est PAS un packshot ghost classique — c'est une VRAIE MISE EN SCÈNE avec ambiance.`,
    ``,
  ]

  // ★ Reference (inspiration) — 0, 1 ou N images
  if (nRefs === 1) {
    intro.push(
      `⚠ IMAGE DE RÉFÉRENCE (inspiration — 1 image attachée) : cette image te donne L'ESPRIT / L'AMBIANCE / LA COMPOSITION à recréer. ` +
      `Copie sa mise en scène, sa lumière, son cadrage, son mood. ` +
      `⚠ MAIS le/les produit(s) montré(s) dans cette référence sont IRRELEVANT — remplace-les par le(s) produit(s) fourni(s) plus bas dans le prompt.`,
    )
  } else if (nRefs > 1) {
    intro.push(
      `⚠ IMAGES DE RÉFÉRENCE (${nRefs} images d'inspiration attachées) : ces ${nRefs} images t'inspirent l'ambiance / le mood / la palette / la composition à créer. ` +
      `Fais la SYNTHÈSE de ces références : combine leurs points communs (lumière, ambiance, style de composition, palette de couleurs), pas nécessairement un détail précis d'une seule. ` +
      `⚠ Les produits montrés dans ces références sont IRRELEVANT — remplace-les par le(s) produit(s) fourni(s) plus bas dans le prompt. Utilise les références uniquement pour l'esprit/mood.`,
    )
  }

  // ★ Decors (fond spécifique)
  if (decors) {
    intro.push(
      `⚠ DÉCOR IMPOSÉ ("${decorsName}" — image jointe) : utilise ce fond EXACTEMENT tel qu'il est. Ne le modifie pas, ne le régénère pas, ` +
      `préserve sa couleur / texture / lumière pixel-perfect. Compose les produits DESSUS.`,
    )
  } else if (nRefs > 0) {
    intro.push(
      `⚠ FOND : puisque aucun décor n'est imposé, reproduis fidèlement le fond / l'ambiance des références d'inspiration.`,
    )
  } else {
    intro.push(
      `⚠ FOND : fond neutre studio (beige, taupe, blanc cassé — au choix selon l'ambiance des produits). ` +
      `Uniforme, propre, éditorial premium.`,
    )
  }

  // ★ Model (mannequin partiel ou total selon inspiration)
  if (model) {
    intro.push(
      `⚠ MANNEQUIN "${modelName}" (photos jointes) : un mannequin ou une PARTIE du corps du mannequin apparaît dans le visuel. ` +
      `Regarde la référence d'inspiration pour comprendre quelle partie apparaît (main, bras, jambe, silhouette partielle, corps entier, etc.) et à quel endroit. ` +
      `Utilise l'identité du mannequin fourni : peau, ethnicité, cheveux, visage. ` +
      `Si le corps entier est visible : applique la morphologie top-model longiligne (jambes longues, silhouette élancée, 9-10 têtes).`,
    )
  } else {
    intro.push(
      `⚠ AUCUN MANNEQUIN dans ce visuel — pure nature morte de produits. Ne fais apparaître AUCUN humain (pas de main, pas de silhouette, pas de partie de corps).`,
    )
  }

  // ★ Description
  if (description) {
    intro.push(``, `⚠ CONSIGNES SPÉCIFIQUES : ${description}`)
  }

  // ★ Fabric + qualité
  intro.push(
    ``,
    `⚠ QUALITÉ : rendu ultra piqué, éclairage soigné et naturel (pas de flash cheap), ombres douces cohérentes, ` +
    `matières bien rendues, palette éditoriale premium. Style Zara / Massimo Dutti / Sézane / Toteme.`,
    `⚠ TISSUS : si des vêtements sont dans le visuel, ils apparaissent parfaitement repassés (lisses, sans plis, sans froissement).`,
  )

  const check = `⚠ SELF-CHECK final :\n` +
    `  1) Composition = ambiance/mood ${nRefs > 1 ? `synthèse des ${nRefs} références d'inspiration` : nRefs === 1 ? 'de la référence d\'inspiration' : '(à imaginer selon les produits)'}\n` +
    `  2) Produits = ceux fournis dans les images "PRODUIT" (couleur/matière exactes, sans hallucinations)\n` +
    `  3) Fond = ${decors ? 'décor imposé (pixel-perfect)' : nRefs > 0 ? 'ambiance des références' : 'fond neutre studio'}\n` +
    `  4) Mannequin = ${model ? 'oui, partie visible selon la référence' : 'ABSENT — pure nature morte, aucun humain'}\n` +
    `Output = un visuel Nature Morte éditorial premium.`

  return `${intro.join('\n')}\n\n${check}`
}

/** Consignes (avant les images) et contrôle final (après les images). */
export function splitNatureMortePrompt(prompt: string): { intro: string; check: string } {
  const i = prompt.lastIndexOf(CHECK_MARK)
  return i > 0 ? { intro: prompt.slice(0, i).trim(), check: prompt.slice(i).trim() } : { intro: prompt.trim(), check: '' }
}
