import { Hono } from "hono";
import { authMiddleware, requireRole } from "../middleware/auth.js";

// Port du domaine "site-settings" (Express: controllers/siteSettingsController.js +
// routes/siteSettingsRoute.js + models/siteSettings.js). Stockage : Cloudflare D1
// (binding "DB"), table "site_settings" — ligne unique id='singleton' (migration 0035),
// plutôt que de reproduire le findOne()-ou-create() de getOrCreateSettings().
const siteSettingsRouter = new Hono();

async function getOrCreateSettings(db) {
  let row = await db.prepare("SELECT * FROM site_settings WHERE id = 'singleton'").first();
  if (!row) {
    const now = new Date().toISOString();
    await db
      .prepare(
        "INSERT INTO site_settings (id, amp_logo_url, updated_by, created_at, updated_at) VALUES ('singleton', NULL, NULL, ?, ?)"
      )
      .bind(now, now)
      .run();
    row = await db.prepare("SELECT * FROM site_settings WHERE id = 'singleton'").first();
  }
  return row;
}

// --- Public : GET / (getSiteSettings) --- pas d'authentification, voir commentaire
// du contrôleur Express : l'image est publique une fois affichée (PartnerDashboard, PDF).
siteSettingsRouter.get("/", async (c) => {
  try {
    const settings = await getOrCreateSettings(c.env.DB);
    return c.json({ ampLogoUrl: settings.amp_logo_url });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- ADMIN uniquement : PATCH / (updateSiteSettings) ---
// Express acceptait un upload multipart (champ "ampLogo") envoyé à Cloudinary via
// streamifier. Pas porté ici : nécessiterait de reproduire l'upload signé Cloudinary
// (HMAC du payload via WebCrypto) et la lecture multipart Hono (c.req.parseBody()),
// non testé faute d'accès à CLOUDINARY_* en environnement Workers — même choix que
// adminUser.post("/:id/partner-logo") dans gestionamp/user.routes.js. Laissé en 501
// explicite ; accepte par contre un ampLogoUrl JSON déjà hébergé ailleurs, au cas où
// l'admin veut juste changer l'URL sans ré-uploader.
siteSettingsRouter.patch("/", authMiddleware(), requireRole("ADMIN"), async (c) => {
  try {
    const contentType = c.req.header("Content-Type") || "";
    if (contentType.includes("multipart/form-data")) {
      return c.json(
        {
          message:
            "Upload de logo (multipart, Cloudinary) non encore porté sur Workers (voir commentaire du code). Envoyez { ampLogoUrl } en JSON si le fichier est déjà hébergé ailleurs.",
        },
        501
      );
    }

    const body = await c.req.json().catch(() => ({}));
    if (!body.ampLogoUrl) {
      return c.json({ message: "ampLogoUrl requis (JSON) — upload multipart non porté, voir 501 ci-dessus." }, 400);
    }

    const user = c.get("user");
    const now = new Date().toISOString();
    await getOrCreateSettings(c.env.DB);
    await c.env.DB.prepare(
      "UPDATE site_settings SET amp_logo_url = ?, updated_by = ?, updated_at = ? WHERE id = 'singleton'"
    )
      .bind(body.ampLogoUrl, user?.id || user?.sub || null, now)
      .run();

    return c.json({ ampLogoUrl: body.ampLogoUrl });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { siteSettingsRouter };
