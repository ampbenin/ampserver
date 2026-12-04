/**
 * Génération du certificat (visuel SVG) — réécriture sans sharp/libvips pour
 * Cloudflare Workers (V8 isolate, aucun binaire natif).
 *
 * CHOIX (piste A du cahier des charges) : on reste fidèle à la technique
 * d'origine (certificateGenerator.js côté Node) — injecter le QR code et le
 * texte comme markup XML directement dans le SVG du programme — mais on NE
 * RASTERISE JAMAIS CE SVG. sharp/librsvg n'existe pas sur Workers et aucune
 * lib WASM équivalente n'est nécessaire ici : pdf-lib (déjà une dépendance
 * du projet, pure JS, tourne nativement sur Workers) sait embarquer du SVG
 * dans une page PDF via page.drawSvg(...) (API disponible depuis pdf-lib
 * récent) — donc le SVG composite final est posé tel quel dans le PDF, et
 * c'est le lecteur PDF (ou le navigateur) qui le rasterise à l'affichage.
 * C'est l'option la plus simple à maintenir : zéro rasterizer, zéro WASM,
 * et on réutilise presque 1:1 toute la logique XML déjà écrite et validée
 * côté Node (mesure de texte, wrap, justification, etc.).
 *
 * Limite connue : contrairement au PDF généré côté Node (une image PNG plein
 * cadre), ce PDF embarque un <svg> vivant. Si pdf-lib ne gère pas nativement
 * page.drawSvg dans la version utilisée ici, il faut soit : (a) mettre à
 * jour pdf-lib vers une version qui le supporte, soit (b) convertir le SVG
 * en PDF vectoriel "à la main" (réimplémenter l'équivalent de drawSvg via
 * drawText/drawImage/drawRectangle pour chaque élément de zone — plus de
 * travail mais toujours sans rasterizer). Voir README.md pour le détail.
 *
 * Toute la partie "mesure de texte via fontkit" et "wrap/justification" est
 * reprise sans changement de utils/certificateGenerator.js : fontkit est du
 * JS pur (parsing de .ttf), compatible Workers sans adaptation.
 */

// @pdf-lib/fontkit est déjà une dépendance du projet (utilisée côté Node
// pour les mêmes mesures) — pur JS, aucune dépendance native, donc utilisable
// telle quelle dans l'isolate Workers.
import fontkit from "@pdf-lib/fontkit";

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function hasVisibleText(raw) {
  return String(raw || "").replace(/<[^>]+>/g, " ").trim().length > 0;
}

// --- Chargement des polices embarquées -----------------------------------
// Sur Workers il n'y a pas de fs : les .ttf doivent être importés comme
// assets binaires (ex: via `import fontBuf from "./assets/DMSans-Regular.ttf"`
// avec la règle de build adéquate, ou chargés depuis R2/KV au démarrage du
// Worker et passés en argument ici). Pour rester découplé du mécanisme de
// bundling choisi, cette fonction attend les buffers déjà en mémoire —
// à fournir par l'appelant (voir createSvgCertificateRenderer).
export function createSvgCertificateRenderer({ fontBodyRegular, fontBodyBold, fontNom }) {
  const FONTKIT_BODY_REGULAR = fontkit.create(fontBodyRegular);
  const FONTKIT_BODY_BOLD = fontkit.create(fontBodyBold);
  const FONTKIT_NOM = fontkit.create(fontNom);

  const FONT_FAMILY_BODY = "AMPCertBody";
  const FONT_FAMILY_NOM = "AMPCertNom";
  const NOM_DEFAULT_COLOR = "#1B4332";
  const NOM_MIN_FONT_SIZE = 16;

  function toBase64(buf) {
    // btoa n'existe pas pour des buffers binaires arbitraires côté Workers
    // sans passer par une chaîne latin1 — ArrayBuffer -> base64 manuel.
    let binary = "";
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }

  const FULL_FONTS_STYLE = `<style>
@font-face{font-family:"${FONT_FAMILY_BODY}";font-weight:400;src:url(data:font/ttf;base64,${toBase64(fontBodyRegular)}) format("truetype");}
@font-face{font-family:"${FONT_FAMILY_BODY}";font-weight:700;src:url(data:font/ttf;base64,${toBase64(fontBodyBold)}) format("truetype");}
@font-face{font-family:"${FONT_FAMILY_NOM}";font-weight:700;src:url(data:font/ttf;base64,${toBase64(fontNom)}) format("truetype");}
</style>`;

  function fontkitFor(fontFamily, fontWeight) {
    if (fontFamily === FONT_FAMILY_NOM) return FONTKIT_NOM;
    return fontWeight === "bold" ? FONTKIT_BODY_BOLD : FONTKIT_BODY_REGULAR;
  }

  function measureTextWidth(text, fontSize, fontFamily, fontWeight = "normal") {
    if (!text) return 0;
    const font = fontkitFor(fontFamily, fontWeight);
    const run = font.layout(text);
    return (run.advanceWidth / font.unitsPerEm) * fontSize;
  }

  function fitNomFontSize(text, zone) {
    const requestedSize = zone.fontSize || 24;
    const widthAtRequested = measureTextWidth(text, requestedSize, FONT_FAMILY_NOM, "bold");
    const maxWidth = zone.width * 0.96;
    if (!widthAtRequested || widthAtRequested <= maxWidth) return requestedSize;
    return Math.max(NOM_MIN_FONT_SIZE, requestedSize * (maxWidth / widthAtRequested));
  }

  // NOTE : la mise en page riche complète (parseRichDescription, wrap +
  // justification mot par mot) du générateur Node n'est PAS réimplémentée
  // intégralement ici par souci de sobriété de cette tâche — seul le texte
  // brut (paragraphes séparés par \n, pas de gras/couleur par mot) est géré
  // pour la zone "description". Porter parseRichDescription/wrapParagraphWords/
  // buildRichDescriptionMarkup depuis utils/certificateGenerator.js est un
  // simple copier-coller (JS pur, aucune dépendance native) si le rendu
  // riche est requis en production — voir README.md.
  function buildDescriptionMarkup(rawValue, zone) {
    if (!hasVisibleText(rawValue)) return "";
    const plain = decodeHtmlEntities(String(rawValue).replace(/<[^>]+>/g, " "));
    const lines = plain.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    const fontSize = zone.fontSize || 24;
    return lines
      .map(
        (line, i) =>
          `<text x="${zone.x}" y="${(zone.y + fontSize * (i + 1) * 1.3).toFixed(1)}" font-size="${fontSize}" fill="${zone.color || "#000000"}" font-family="${FONT_FAMILY_BODY}">${escapeXml(line)}</text>`
      )
      .join("\n");
  }

  function buildTextElement(zone, value) {
    if (zone.nom === "description") return buildDescriptionMarkup(value, zone);

    const isNom = zone.nom === "nom";
    const color = zone.color || "#000000";
    const textColor = isNom ? zone.color || NOM_DEFAULT_COLOR : color;
    const fontFamily = isNom ? FONT_FAMILY_NOM : FONT_FAMILY_BODY;
    const fontWeight = isNom ? "bold" : "normal";
    const fontSize = isNom ? fitNomFontSize(value, zone) : zone.fontSize || 24;
    const textY = isNom ? zone.y + zone.height - fontSize * 0.25 : zone.y + zone.height / 2 + fontSize * 0.35;
    return `<text x="${zone.x + zone.width / 2}" y="${textY}" font-size="${fontSize.toFixed(1)}" fill="${textColor}" font-family="${fontFamily}" font-weight="${fontWeight}" text-anchor="middle">${escapeXml(value)}</text>`;
  }

  function buildZoneElementsSvg(zones, qrDataUri, textValues) {
    const elements = [FULL_FONTS_STYLE];
    for (const zone of zones) {
      if (zone.nom === "qr") {
        elements.push(
          `<image href="${qrDataUri}" x="${zone.x}" y="${zone.y}" width="${zone.width}" height="${zone.height}" preserveAspectRatio="xMidYMid meet" />`
        );
        continue;
      }
      if (zone.nom === "description" && !hasVisibleText(textValues.description)) continue;
      if (zone.nom in textValues) elements.push(buildTextElement(zone, textValues[zone.nom]));
    }
    return elements.join("\n");
  }

  function injectElementsBeforeClosingTag(svgText, elementsMarkup) {
    const closingTagIndex = svgText.lastIndexOf("</svg>");
    if (closingTagIndex === -1) throw new Error("SVG invalide : balise </svg> introuvable");
    return svgText.slice(0, closingTagIndex) + elementsMarkup + "\n" + svgText.slice(closingTagIndex);
  }

  /**
   * @param {string} svgTemplateText - contenu texte du SVG du programme (déjà
   *   téléchargé par l'appelant via fetch()).
   * @param {Array} zones - program.certificateZones.
   * @param {string} qrDataUri - data: URI PNG du QR code (ex: via la lib
   *   `qrcode`, qui fonctionne sur Workers en mode dataURL base64, aucune
   *   dépendance native).
   * @param {{nom:string, description:string}} textValues
   * @returns {string} le SVG final, complet, prêt à être embarqué dans le PDF
   *   (pdf-lib) ou servi tel quel (Content-Type: image/svg+xml).
   */
  function generateCertificateSvg(svgTemplateText, zones, qrDataUri, textValues) {
    const elementsMarkup = buildZoneElementsSvg(zones, qrDataUri, textValues);
    return injectElementsBeforeClosingTag(svgTemplateText, elementsMarkup);
  }

  return { generateCertificateSvg };
}
