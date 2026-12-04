# Certificats sans sharp (Cloudflare Workers)

- **Cas SVG** (`generateCertificateSvg.js`) : injection XML inchangée, mais
  pas de rasterisation — le SVG final est embarqué tel quel dans le PDF via
  `page.drawSvg` de pdf-lib. Limite : vérifier que la version de pdf-lib
  utilisée supporte bien `drawSvg` (sinon réimplémenter zone par zone avec
  `drawText`/`drawImage`). Rendu riche (gras/couleur par mot) non porté,
  seulement texte brut multi-paragraphes.
- **Cas raster** (`generateCertificateRaster.js`) : compositing via
  `@cf-wasm/photon` (WASM, à ajouter dans `cloudflare/package.json` —
  inexistant pour l'instant, donc pas modifié automatiquement). Photon ne
  dessine pas de texte : `renderTextZoneToPng()` est un **placeholder qui
  lève une erreur** — aucun rasterizer SVG→PNG pur-WASM équivalent à
  librsvg n'a été validé. Deux pistes dans le fichier (service externe de
  rasterisation, ou police bitmap dessinée pixel par pixel).

## À tester manuellement avant prod
- Rendu visuel réel (positions de zones, lisibilité du texte) sur un vrai
  déploiement Worker — impossible à vérifier sans déployer.
- `page.drawSvg` : existe-t-il dans la version de pdf-lib du projet ?
- Résoudre et tester `renderTextZoneToPng` (cas raster) — bloquant tant que
  non résolu.
- `watermark()`/`resize()` de `@cf-wasm/photon` : signatures exactes (types
  `BigInt`, filtre de resize) à confirmer contre la version installée.
- Chargement des polices (.ttf) en bytes dans l'isolate Worker (asset bundlé
  vs KV/R2) — non tranché ici.
