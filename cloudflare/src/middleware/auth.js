// On utilise `jose` plutot que `jsonwebtoken` car jsonwebtoken depend de l'API Node "crypto"
// non disponible dans le runtime Cloudflare Workers, alors que jose utilise WebCrypto (compatible Workers).
import { jwtVerify } from "jose";

function authMiddleware(secret) {
  return async (c, next) => {
    const authHeader = c.req.header("Authorization") || "";
    const [scheme, token] = authHeader.split(" ");

    if (scheme !== "Bearer" || !token) {
      return c.json({ error: "Non authentifie : token manquant" }, 401);
    }

    try {
      const secretKey = new TextEncoder().encode(secret || c.env.JWT_SECRET);
      const { payload } = await jwtVerify(token, secretKey);
      c.set("user", payload);
      await next();
    } catch (err) {
      return c.json({ error: "Token invalide ou expire" }, 401);
    }
  };
}

// Equivalent de middlewares/gestionamp/roleMiddleware.js côté Express —
// à utiliser APRES authMiddleware (lit c.get("user"), posé par celui-ci).
// Ajouté le 2026-12-04 : le premier domaine porté (contact/newsletter/member)
// avait improvisé un check de rôle ad-hoc faute de ce middleware partagé —
// toute route admin suivante doit utiliser celui-ci à la place.
function requireRole(...allowedRoles) {
  return async (c, next) => {
    const user = c.get("user");
    if (!user || !allowedRoles.includes(user.role)) {
      return c.json({ error: "Acces refuse : role insuffisant" }, 403);
    }
    await next();
  };
}

export { authMiddleware, requireRole };
