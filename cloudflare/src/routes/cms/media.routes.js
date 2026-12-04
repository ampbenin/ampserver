import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";
import { uploadToCloudinary } from "../../lib/cloudinaryUpload.js";

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 Mo
const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/svg+xml"];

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
      _id: row.id,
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
// Port de controllers/cms/mediaController.js#upload : multipart (champ "file"),
// upload signé direct vers Cloudinary via cloudinaryUpload.js (voir ce fichier
// pour le détail de l'implémentation HTTP/WebCrypto), puis insertion des
// métadonnées dans D1 (table "cms_media").
mediaRouter.post("/", async (c) => {
  try {
    const body = await c.req.parseBody().catch(() => ({}));
    const file = body.file;

    if (!(file instanceof File)) {
      return c.json({ message: "Aucun fichier reçu" }, 400);
    }
    if (file.size > MAX_FILE_SIZE) {
      return c.json({ message: "Fichier trop volumineux (max 10 Mo)" }, 400);
    }
    if (file.type && !ALLOWED_IMAGE_TYPES.includes(file.type)) {
      return c.json({ message: "Type de fichier non autorisé (image attendue)" }, 400);
    }

    const folder = body.folder ? `ong-site/cms/${body.folder}` : "ong-site/cms";

    let uploaded;
    try {
      uploaded = await uploadToCloudinary(c.env.CLOUDINARY_URL, file, { folder });
    } catch (uploadError) {
      console.error(uploadError);
      return c.json({ message: "Échec de l'upload vers Cloudinary", error: uploadError.message }, 500);
    }

    const user = c.get("user");
    const now = new Date().toISOString();
    const id = crypto.randomUUID().replace(/-/g, "");

    await c.env.DB.prepare(
      "INSERT INTO cms_media (id, url, public_id, folder, alt, uploaded_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(id, uploaded.secureUrl, uploaded.publicId, folder, body.alt || "", user?.id || user?.sub || null, now, now)
      .run();

    const row = await c.env.DB.prepare("SELECT * FROM cms_media WHERE id = ?").bind(id).first();

    return c.json(
      {
        id: row.id,
        _id: row.id,
        url: row.url,
        publicId: row.public_id,
        folder: row.folder,
        alt: row.alt,
        uploadedBy: row.uploaded_by,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
      201
    );
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

export { mediaRouter };
