# Atlas Data API client (Workers)

**Setup côté Atlas** : ouvrir le cluster > App Services / Data API > "Enable the Data API",
noter l'App ID affiché, puis créer une clé API dans la même page (Data API > API Keys).
Restreindre si possible la clé par IP/App.

**Variables d'env Worker** (via `wrangler.toml` / secrets) :
- `ATLAS_API_KEY`
- `ATLAS_APP_ID`
- `ATLAS_DATA_SOURCE` (nom du cluster, ex: `Cluster0`)
- base de données passée explicitement à la factory.

**Exemple d'usage** :
```js
const db = createAtlasClient({
  apiKey: env.ATLAS_API_KEY, appId: env.ATLAS_APP_ID,
  dataSource: env.ATLAS_DATA_SOURCE, database: 'amp_benin',
});
const user = await db.findOne('users', { email });
await db.updateOne('users', { _id: user._id }, { $set: { lastLogin: new Date() } });
```

**Attention** : l'Atlas Data API facture par requête et impose des limites de débit
(rate limits) — à vérifier sur le dashboard Atlas avant tout déploiement à fort trafic ;
elle peut nécessiter un plan payant au-delà du tier gratuit.
