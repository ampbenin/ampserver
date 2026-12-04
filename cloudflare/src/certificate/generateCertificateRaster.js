/**
 * Génération du certificat (visuel raster PNG/JPG) — réécriture sans sharp
 * pour Cloudflare Workers.
 *
 * CHOIX (piste B) : un PNG/JPG n'a pas de structure XML où injecter du markup
 * — il faut un vrai compositing pixel par pixel (fond + QR + texte). Sharp
 * est basé sur libvips (binaire natif), inutilisable sur Workers.
 *
 * DÉPENDANCE WASM CHOISIE : `@cf-wasm/photon` (binding WASM de Photon,
 * maintenu spécifiquement pour l'environnement Workers — c'est la lib citée
 * dans le cahier des charges et c'est bien la plus simple à intégrer ici :
 * aucune étape de build supplémentaire, elle s'importe directement).
 * À ajouter : `"@cf-wasm/photon": "^X"` dans cloudflare/package.json — ce
 * fichier n'existe pas encore dans ce dossier, donc rien n'a été modifié
 * automatiquement ; ajouter la dépendance manuellement (`npm install
 * @cf-wasm/photon` depuis cloudflare/) avant de faire tourner ce module.
 *
 * API Photon utilisée :
 *  - PhotonImage.new_from_byteslice(bytes) : charge un PNG/JPG en mémoire.
 *  - watermark(base, overlay, x, y) : colle `overlay` sur `base` aux
 *    coordonnées (x, y) — exactement l'équivalent de sharp().composite().
 *  - get_bytes() / get_bytes_jpeg() : sérialise le résultat.
 *
 * TEXTE : Photon ne sait PAS dessiner du texte nativement (pas de moteur de
 * police intégré, contrairement à librsvg+Pango côté sharp). Contournement
 * retenu (le même que suggéré dans le cahier des charges) : chaque zone de
 * texte ("nom", "description") est d'abord pré-rendue comme un petit SVG
 * autonome (même logique XML que generateCertificateSvg.js, avec @font-face
 * embarqué pour ne pas dépendre de polices système — inexistantes sur
 * Workers de toute façon), puis CE SVG est rasterisé en PNG via
 * `PhotonImage.new_from_byteslice` — Photon sait décoder un PNG/JPG mais PAS
 * du SVG brut : il faut donc une étape de rasterisation SVG->PNG en amont.
 * @cf-wasm/photon n'offre pas ça nativement (Photon lui-même ne rasterise
 * pas de SVG). Deux options réalistes :
 *   1) Rendre chaque mini-SVG de zone en PNG via un service externe léger
 *      (ex: endpoint d'un autre Worker/service tiers dédié à la conversion
 *      SVG->PNG, ou une Durable Object/Container si le plan Workers le
 *      permet) — ajoute une dépendance réseau.
 *   2) Dessiner le texte "à la main" en pixels via l'API bas niveau de
 *      Photon (elle expose du dessin de formes/pixels, pas de glyphes) en
 *      portant un petit rasterizer de police bitmap (ex: police pixel fixe
 *      embarquée) — plus de travail, mais zéro dépendance externe.
 * Ce fichier implémente un PLACEHOLDER pour cette étape (renderTextZoneToPng)
 * qui DOIT être remplacé avant mise en production — voir README.md : c'est
 * le principal inconnu non résolu de cette tâche (aucun rasterizer
 * SVG->PNG pur-WASM-Workers équivalent à librsvg n'a été identifié avec
 * certitude ; à valider par un test réel avant de choisir l'option 1 ou 2).
 */

// @cf-wasm/photon : WASM, compatible Workers — voir commentaire d'en-tête.
import { PhotonImage, watermark } from "@cf-wasm/photon";

function hasVisibleText(raw) {
  return String(raw || "").replace(/<[^>]+>/g, " ").trim().length > 0;
}

/**
 * PLACEHOLDER à remplacer par une vraie rasterisation SVG->PNG (voir
 * commentaire d'en-tête, options 1/2). Doit retourner un Uint8Array PNG de
 * taille (width, height) avec `text` dessiné dedans.
 */
async function renderTextZoneToPng(_text, _zoneStyle, width, height) {
  throw new Error(
    "renderTextZoneToPng() non implémenté : aucun rasterizer SVG->PNG pur-WASM " +
      "n'est câblé ici (voir generateCertificateRaster.js, README.md). " +
      `Zone demandée : ${width}x${height}.`
  );
}

/**
 * @param {Uint8Array} baseImageBytes - PNG/JPG de fond (program.certificateTemplateUrl,
 *   déjà téléchargé par l'appelant).
 * @param {Array} zones - program.certificateZones.
 * @param {Uint8Array} qrPngBytes - PNG brut du QR code (ex: lib `qrcode`,
 *   sortie dataURL décodée en bytes — pas de dépendance native).
 * @param {{nom:string, description:string}} textValues
 * @returns {Promise<Uint8Array>} PNG composite final.
 */
export async function generateCertificateRaster(baseImageBytes, zones, qrPngBytes, textValues) {
  let base = PhotonImage.new_from_byteslice(baseImageBytes);

  for (const zone of zones) {
    const left = Math.round(zone.x);
    const top = Math.round(zone.y);
    const width = Math.max(1, Math.round(zone.width));
    const height = Math.max(1, Math.round(zone.height));

    if (zone.nom === "qr") {
      const qrImage = PhotonImage.new_from_byteslice(qrPngBytes);
      // Photon n'a pas de resize dédié exposé ici par souci de sobriété —
      // si le QR source (ex: 512x512) ne correspond pas à la zone, utiliser
      // `resize()` de @cf-wasm/photon avant watermark() (API disponible,
      // ex: `resize(qrImage, width, height, SamplingFilter.Nearest)`).
      base = watermark(base, qrImage, BigInt(left), BigInt(top));
      qrImage.free();
      continue;
    }

    if (zone.nom === "description" && !hasVisibleText(textValues.description)) continue;
    if (zone.nom in textValues) {
      const textPngBytes = await renderTextZoneToPng(textValues[zone.nom], zone, width, height);
      const textImage = PhotonImage.new_from_byteslice(textPngBytes);
      base = watermark(base, textImage, BigInt(left), BigInt(top));
      textImage.free();
    }
  }

  const outBytes = base.get_bytes();
  base.free();
  return outBytes;
}
