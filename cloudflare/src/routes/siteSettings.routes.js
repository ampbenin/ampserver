import { Hono } from "hono";
import { authMiddleware, requireRole } from "../middleware/auth.js";
import { uploadToCloudinary } from "../lib/cloudinaryUpload.js";

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 Mo
const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/svg+xml"];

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
// Express acceptait un upload multipart (champ "ampLogo") envoyé à Cloudinary.
// Porté ici via l'upload signé direct (voir lib/cloudinaryUpload.js). Accepte
// aussi un ampLogoUrl JSON déjà hébergé ailleurs (au cas où l'admin veut juste
// changer l'URL sans ré-uploader), comme avant.
siteSettingsRouter.patch("/", authMiddleware(), requireRole("ADMIN"), async (c) => {
  try {
    const contentType = c.req.header("Content-Type") || "";
    const user = c.get("user");
    const now = new Date().toISOString();
    let ampLogoUrl;

    if (contentType.includes("multipart/form-data")) {
      const body = await c.req.parseBody().catch(() => ({}));
      const file = body.ampLogo;

      if (!(file instanceof File)) {
        return c.json({ message: "Aucun fichier reçu (champ ampLogo attendu)" }, 400);
      }
      if (file.size > MAX_FILE_SIZE) {
        return c.json({ message: "Fichier trop volumineux (max 10 Mo)" }, 400);
      }
      if (file.type && !ALLOWED_IMAGE_TYPES.includes(file.type)) {
        return c.json({ message: "Type de fichier non autorisé (image attendue)" }, 400);
      }

      try {
        const uploaded = await uploadToCloudinary(c.env.CLOUDINARY_URL, file, { folder: "ong-site/site-settings" });
        ampLogoUrl = uploaded.secureUrl;
      } catch (uploadError) {
        console.error(uploadError);
        return c.json({ message: "Échec de l'upload vers Cloudinary", error: uploadError.message }, 500);
      }
    } else {
      const body = await c.req.json().catch(() => ({}));
      if (!body.ampLogoUrl) {
        return c.json({ message: "ampLogoUrl requis (JSON) ou fichier multipart (champ ampLogo)" }, 400);
      }
      ampLogoUrl = body.ampLogoUrl;
    }

    await getOrCreateSettings(c.env.DB);
    await c.env.DB.prepare(
      "UPDATE site_settings SET amp_logo_url = ?, updated_by = ?, updated_at = ? WHERE id = 'singleton'"
    )
      .bind(ampLogoUrl, user?.id || user?.sub || null, now)
      .run();

    return c.json({ ampLogoUrl });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { siteSettingsRouter };
