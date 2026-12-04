import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port du module CMS "media" (Express: controllers/cms/mediaController.js,
// models/cms/Media.js, routes/cms/media.js).
// Stockage : Cloudflare D1 (binding "DB"), table "cms_media". Toutes les routes
// sont réservées ADMIN/EDITOR, comme côté Express (router.use(authMiddleware, roleMiddleware(...))).
const mediaRouter = new Hono();

mediaRouter.use("*", authMiddleware(), requireRole("ADMIN", "EDITOR"));

// --- GET / (list) : pagination simple, tri par date de création décroissante ---
mediaRouter.get("/", async (c) => {
  try {
    const page = Number(c.req.query("page") || 1);
    const limit = Number(c.req.query("limit") || 40);
    const safePage = Number.isFinite(page) && page > 0 ? page : 1;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : 40;
    const offset = (safePage - 1) * safeLimit;

    const { results } = await c.env.DB.prepare(
      "SELECT * FROM cms_media ORDER BY created_at DESC LIMIT ? OFFSET ?"
    )
      .bind(safeLimit, offset)
      .all();

    const totalRow = await c.env.DB.prepare("SELECT COUNT(*) AS total FROM cms_media").first();

    const items = (results || []).map((row) => ({
      id: row.id,
      url: row.url,
      publicId: row.public_id,
      folder: row.folder,
      alt: row.alt,
      uploadedBy: row.uploaded_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));

    return c.json({
      success: true,
      items,
      total: totalRow?.total || 0,
      page: safePage,
      limit: safeLimit,
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// --- POST / (upload) ---
// Côté Express : multer (memoryStorage) lit le fichier multipart, puis
// streamifier pipe le buffer vers cloudinary.uploader.upload_stream (SDK Node,
// authentifié via CLOUDINARY_URL chargée par dotenv). Rien de tout cela n'est
// disponible tel quel sur Workers :
//   - le SDK `cloudinary` dépend de l'API Node "stream"/"fs", absente du runtime ;
//   - une vraie ré-implémentation est possible en théorie (upload signé HTTP :
//     c.req.parseBody() pour récupérer le File/Blob, conversion en
//     ArrayBuffer/Uint8Array, signature HMAC-SHA1 du payload via crypto.subtle,
//     puis fetch vers https://api.cloudinary.com/v1_1/{cloud_name}/image/upload) ;
//   - MAIS aucune variable CLOUDINARY_* (cloud_name / api_key / api_secret)
//     n'est provisionnée dans ce Worker (wrangler.toml ne déclare que DB et
//     JWT_SECRET), et `wrangler dev` n'est pas disponible ici pour vérifier la
//     signature HMAC et le round-trip réel vers l'API Cloudinary.
// Même décision que pour la route POST /gestionamp/api/users/:id/partner-logo
// (cloudflare/src/routes/gestionamp/user.routes.js) : 501 explicite plutôt
// qu'un upload à moitié fiable et non testé. À compléter dans un portage dédié
// au stockage d'images, une fois les secrets Cloudinary provisionnés sur ce
// Worker et un moyen de tester disponible.
mediaRouter.post("/", async (c) => {
  return c.json(
    { message: "Upload de média non encore porté sur Workers (voir commentaire du code)." },
    501
  );
});

export { mediaRouter };
