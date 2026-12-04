# Backend AMP Benin - Cloudflare Workers (Hono)

Portage progressif du backend Express vers Cloudflare Workers via Hono.
Le serveur Express (`ampserver.js`) reste en production et n'est pas touche ici.

## Lancer en local

```
npm install
npm run dev
```
(equivaut a `wrangler dev`)

## Deployer

```
npm run deploy
```
(equivaut a `wrangler deploy`)

## Convention pour ajouter une route

1. Creer un fichier `src/routes/<domaine>.routes.js` (ex: `users.routes.js`),
   un router Hono par domaine fonctionnel (equivalent d'un controller Express).
2. L'importer et le monter dans `src/index.js` avec
   `app.route("/api/<domaine>", monRouter)`.
3. Pour une route protegee, appliquer `authMiddleware` (`src/middleware/auth.js`)
   sur le router ou la route concernee.

Voir `src/routes/example.routes.js` pour un exemple complet.
