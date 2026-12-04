import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";
import { uploadToCloudinary } from "../../lib/cloudinaryUpload.js";

// Port du module CMS "badge campaigns" (Express: controllers/cms/badgeCampaignController.js,
// controllers/cms/badgeParticipantController.js, controllers/cms/badgePartnerRequestController.js,
// models/cms/BadgeCampaign.js, models/cms/BadgeParticipant.js, models/cms/BadgePartnerRequest.js,
// routes/cms/badgeCampaigns.js). Stockage : Cloudflare D1 (binding "DB"), tables
// cms_badge_campaigns / cms_badge_participants / cms_badge_partner_requests (migration 0012).
//
// Rate-limiting : l'original applique `authLimiter` (limiteur par IP, cf.
// config/rateLimit.js) sur les 3 routes publiques POST (download, partner-requests,
// participants). Ce portage l'OMET volontairement, comme pour loginAttemptLimiter
// dans auth.routes.js : un rate-limit par IP a besoin d'un state partagé entre
// requêtes (compteur + fenêtre temporelle) qui n'existe pas nativement dans le
// runtime Workers sans un binding dédié (KV/Durable Object). Sans ce binding —
// absent du périmètre de cette tâche (il ne faut toucher ni index.js ni
// package.json/wrangler config) — le simuler reviendrait à une protection
// cosmétique qui ne protégerait rien. Mieux vaut l'omettre explicitement, documenté
// ici, qu'une fausse sécurité. À ajouter dans un portage ultérieur dédié au
// rate-limiting commun (probablement un binding KV partagé entre domaines).
//
// Upload d'image (gabarit de campagne via `uploadImage`, logo partenaire via
// `upload.single("logo")`) : comme pour la route partner-logo de
// routes/gestionamp/user.routes.js, l'upload Cloudinary n'est pas porté ici et
// renvoie un 501 explicite. Un upload réel nécessiterait de reproduire la
// signature HMAC-SHA1 Cloudinary (faisable via crypto.subtle côté Workers) et la
// lecture multipart via `c.req.parseBody()`, mais cela reste non testé faute
// d'accès à CLOUDINARY_* en environnement Workers, et il s'agit du même besoin
// transverse (stockage d'images) déjà laissé en 501 ailleurs — à traiter dans un
// portage dédié commun à tous les domaines gestionamp/cms qui uploadent des
// fichiers binaires, plutôt que de le dupliquer à moitié ici.

const badgeCampaignRouter = new Hono();
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_PAGE_SIZE = 100;
const BCC_BATCH_SIZE = 50;

const newId = () => crypto.randomUUID().replace(/-/g, "");

const escapeRegexForLike = (value) => value.replace(/[%_]/g, (m) => `\\${m}`);

// Équivalent de utils/badgeBulkMail.js#sendBulkEmail côté Express : envoi groupé
// en copie cachée. CORRECTIF 2026-12-04 : la première version de ce portage
// envoyait des lots de 50 adresses dans un même tableau "to" en pensant
// simuler un BCC — en réalité l'API Resend (comme tout en-tête "to") montre
// CHAQUE destinataire du lot aux autres destinataires du même lot, ce qui
// fuitait leurs adresses email entre eux (régression de confidentialité
// vs. le vrai BCC Express d'origine). Un appel HTTP par destinataire est la
// seule façon fiable d'obtenir l'équivalent BCC via l'API HTTP de Resend
// sans dépendre d'un support natif "bcc" non confirmé ici. Appel direct
// (pas de SDK npm), comme sendResendEmail dans auth.routes.js.
// c.env.RESEND_API_KEY attendu.
const sendBulkEmail = async (c, recipients, subject, message) => {
  const unique = [...new Set(recipients.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  const html = `<p>${message.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch])).replace(/\n/g, "<br>")}</p>`;

  let sent = 0;
  for (let i = 0; i < unique.length; i += BCC_BATCH_SIZE) {
    const batch = unique.slice(i, i + BCC_BATCH_SIZE);
    await Promise.all(
      batch.map((to) =>
        fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ from: "AMP BENIN <candidatures@ampbenin.org>", to, subject, html }),
        })
      )
    );
    sent += batch.length;
  }
  return sent;
};

const mapCampaign = (row) => ({
  id: row.id,
  _id: row.id,
  slug: row.slug,
  title: row.title,
  description: row.description,
  templateUrl: row.template_url,
  templatePublicId: row.template_public_id,
  photoZone: JSON.parse(row.photo_zone),
  nameZone: JSON.parse(row.name_zone),
  bannerUrl: row.banner_url,
  bannerPublicId: row.banner_public_id,
  partners: JSON.parse(row.partners || "[]"),
  nameAlign: row.name_align,
  nameMode: row.name_mode,
  nameFontScale: row.name_font_scale,
  stats: { views: row.stats_views, downloads: row.stats_downloads },
  frameShape: row.frame_shape,
  frameStyle: row.frame_style,
  frameColor: row.frame_color,
  colors: JSON.parse(row.colors || "{}"),
  status: row.status,
  updatedBy: row.updated_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const mapCampaignPublic = (row) => {
  const full = mapCampaign(row);
  delete full.updatedBy;
  delete full.templatePublicId;
  delete full.bannerPublicId;
  delete full.stats;
  return full;
};

const mapParticipant = (row, campaignTitle) => ({
  id: row.id,
  _id: row.id,
  campaignId: row.campaign_id,
  name: row.name,
  email: row.email,
  whatsapp: row.whatsapp,
  countryCity: row.country_city,
  campaignTitle,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const mapPartnerRequest = (row, campaignTitle) => ({
  id: row.id,
  _id: row.id,
  campaignId: row.campaign_id,
  structureName: row.structure_name,
  email: row.email,
  phone: row.phone,
  actionDescription: row.action_description,
  contribution: row.contribution,
  logoUrl: row.logo_url,
  logoPublicId: row.logo_public_id,
  status: row.status,
  campaignTitle,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const campaignTitlesById = async (c, campaignIds) => {
  const ids = [...new Set(campaignIds)].filter(Boolean);
  const titleById = new Map();
  if (ids.length === 0) return titleById;
  const placeholders = ids.map(() => "?").join(",");
  const rows = await c.env.DB.prepare(
    `SELECT id, title FROM cms_badge_campaigns WHERE id IN (${placeholders})`
  )
    .bind(...ids)
    .all();
  for (const r of rows.results) titleById.set(r.id, r.title);
  return titleById;
};

/* ==================== Campagnes ==================== */

// 🌐 GET /public/:slug — lire une campagne publiée (getPublished)
badgeCampaignRouter.get("/public/:slug", async (c) => {
  try {
    const slug = c.req.param("slug");
    const row = await c.env.DB.prepare(
      "SELECT * FROM cms_badge_campaigns WHERE slug = ? AND status = 'PUBLISHED'"
    )
      .bind(slug)
      .first();

    if (!row) return c.json({ message: "Campagne non trouvée" }, 404);

    c.executionCtx?.waitUntil(
      c.env.DB.prepare("UPDATE cms_badge_campaigns SET stats_views = stats_views + 1 WHERE id = ?")
        .bind(row.id)
        .run()
    );

    return c.json(mapCampaignPublic(row));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// 🌐 POST /public/:slug/download — compteur de téléchargements (trackDownload)
// Rate-limiting par IP omis : voir commentaire d'en-tête du fichier.
badgeCampaignRouter.post("/public/:slug/download", async (c) => {
  try {
    const slug = c.req.param("slug");
    const result = await c.env.DB.prepare(
      "UPDATE cms_badge_campaigns SET stats_downloads = stats_downloads + 1 WHERE slug = ? AND status = 'PUBLISHED'"
    )
      .bind(slug)
      .run();

    if (!result.meta?.changes) return c.json({ message: "Campagne non trouvée" }, 404);
    return c.json({ success: true });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

const requireAdmin = [authMiddleware(), requireRole("ADMIN")];

// 🔐 GET / — lister toutes les campagnes (list)
badgeCampaignRouter.get("/", ...requireAdmin, async (c) => {
  try {
    const rows = await c.env.DB.prepare(
      "SELECT * FROM cms_badge_campaigns ORDER BY created_at DESC"
    ).all();
    return c.json(rows.results.map(mapCampaign));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 Mo
const CAMPAIGN_IMAGE_MIMETYPES = ["image/png", "image/jpeg", "image/webp", "image/svg+xml"];

// 🔐 POST /upload-image — uploadImage : upload du gabarit de campagne (Cloudinary).
// Mirror de controllers/cms/badgeCampaignController.js#uploadImage.
badgeCampaignRouter.post("/upload-image", ...requireAdmin, async (c) => {
  try {
    const body = await c.req.parseBody().catch(() => null);
    const file = body?.file;
    if (!(file instanceof File)) {
      return c.json({ message: "Aucun fichier reçu" }, 400);
    }
    if (!CAMPAIGN_IMAGE_MIMETYPES.includes(file.type)) {
      return c.json({ message: "Format d'image non supporté (PNG, JPG, WebP ou SVG uniquement)" }, 400);
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      return c.json({ message: "Fichier trop volumineux (10 Mo maximum)" }, 400);
    }

    try {
      const uploaded = await uploadToCloudinary(c.env.CLOUDINARY_URL, file, {
        folder: "amp-benin/badge-campaigns",
      });
      return c.json({ url: uploaded.secureUrl, publicId: uploaded.publicId }, 201);
    } catch (uploadError) {
      console.error("❌ upload-image (badge campaign, Cloudinary) erreur :", uploadError);
      return c.json({ message: "Échec de l'upload du gabarit", error: uploadError.message }, 500);
    }
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

const pickFields = (body) => {
  const {
    slug, title, description, templateUrl, templatePublicId, photoZone, nameZone,
    nameAlign, nameMode, nameFontScale, frameShape, frameStyle, frameColor, colors,
    bannerUrl, bannerPublicId, partners, status,
  } = body;
  return {
    ...(slug !== undefined && { slug: String(slug).trim().toLowerCase() }),
    ...(title !== undefined && { title }),
    ...(description !== undefined && { description }),
    ...(templateUrl !== undefined && { templateUrl }),
    ...(templatePublicId !== undefined && { templatePublicId }),
    ...(photoZone !== undefined && { photoZone }),
    ...(nameZone !== undefined && { nameZone }),
    ...(nameAlign !== undefined && { nameAlign }),
    ...(nameMode !== undefined && { nameMode }),
    ...(nameFontScale !== undefined && { nameFontScale }),
    ...(frameShape !== undefined && { frameShape }),
    ...(frameStyle !== undefined && { frameStyle }),
    ...(frameColor !== undefined && { frameColor }),
    ...(colors !== undefined && { colors }),
    ...(bannerUrl !== undefined && { bannerUrl }),
    ...(bannerPublicId !== undefined && { bannerPublicId }),
    ...(partners !== undefined && { partners }),
    ...(status !== undefined && { status }),
  };
};

// 🔐 POST / — créer une campagne (create)
badgeCampaignRouter.post("/", ...requireAdmin, async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const fields = pickFields(body);

    if (!fields.slug || !SLUG_PATTERN.test(fields.slug)) {
      return c.json({ message: "Identifiant d'URL invalide (lettres minuscules, chiffres et tirets)" }, 400);
    }
    if (!fields.title || !fields.templateUrl || !fields.photoZone || !fields.nameZone) {
      return c.json({ message: "Champs obligatoires manquants (title, templateUrl, photoZone, nameZone)" }, 400);
    }

    const existing = await c.env.DB.prepare("SELECT id FROM cms_badge_campaigns WHERE slug = ?")
      .bind(fields.slug)
      .first();
    if (existing) return c.json({ message: "Cet identifiant d'URL est déjà utilisé" }, 409);

    const now = new Date().toISOString();
    const id = newId();
    const updatedBy = user?.id || user?.sub || null;

    await c.env.DB.prepare(
      `INSERT INTO cms_badge_campaigns
        (id, slug, title, description, template_url, template_public_id, photo_zone, name_zone,
         banner_url, banner_public_id, partners, name_align, name_mode, name_font_scale,
         frame_shape, frame_style, frame_color, colors, status, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        fields.slug,
        fields.title,
        fields.description ?? "",
        fields.templateUrl,
        fields.templatePublicId ?? null,
        JSON.stringify(fields.photoZone),
        JSON.stringify(fields.nameZone),
        fields.bannerUrl ?? null,
        fields.bannerPublicId ?? null,
        JSON.stringify(fields.partners ?? []),
        fields.nameAlign ?? "center",
        fields.nameMode ?? "required",
        fields.nameFontScale ?? 100,
        fields.frameShape ?? "square",
        fields.frameStyle ?? "none",
        fields.frameColor ?? "#1B4332",
        JSON.stringify(fields.colors ?? { accent: "#1B4332", nameText: "#FFFFFF" }),
        fields.status ?? "DRAFT",
        updatedBy,
        now,
        now
      )
      .run();

    const row = await c.env.DB.prepare("SELECT * FROM cms_badge_campaigns WHERE id = ?").bind(id).first();
    return c.json(mapCampaign(row), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// 🔐 PUT /:id — modifier une campagne (update)
badgeCampaignRouter.put("/:id", ...requireAdmin, async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const fields = pickFields(body);

    if (fields.slug && !SLUG_PATTERN.test(fields.slug)) {
      return c.json({ message: "Identifiant d'URL invalide (lettres minuscules, chiffres et tirets)" }, 400);
    }

    const existing = await c.env.DB.prepare("SELECT * FROM cms_badge_campaigns WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Campagne non trouvée" }, 404);

    if (fields.slug && fields.slug !== existing.slug) {
      const dupe = await c.env.DB.prepare("SELECT id FROM cms_badge_campaigns WHERE slug = ? AND id != ?")
        .bind(fields.slug, id)
        .first();
      if (dupe) return c.json({ message: "Cet identifiant d'URL est déjà utilisé" }, 409);
    }

    const now = new Date().toISOString();
    const updatedBy = user?.id || user?.sub || null;
    const merged = {
      slug: fields.slug ?? existing.slug,
      title: fields.title ?? existing.title,
      description: fields.description ?? existing.description,
      templateUrl: fields.templateUrl ?? existing.template_url,
      templatePublicId: fields.templatePublicId ?? existing.template_public_id,
      photoZone: fields.photoZone ? JSON.stringify(fields.photoZone) : existing.photo_zone,
      nameZone: fields.nameZone ? JSON.stringify(fields.nameZone) : existing.name_zone,
      bannerUrl: fields.bannerUrl ?? existing.banner_url,
      bannerPublicId: fields.bannerPublicId ?? existing.banner_public_id,
      partners: fields.partners ? JSON.stringify(fields.partners) : existing.partners,
      nameAlign: fields.nameAlign ?? existing.name_align,
      nameMode: fields.nameMode ?? existing.name_mode,
      nameFontScale: fields.nameFontScale ?? existing.name_font_scale,
      frameShape: fields.frameShape ?? existing.frame_shape,
      frameStyle: fields.frameStyle ?? existing.frame_style,
      frameColor: fields.frameColor ?? existing.frame_color,
      colors: fields.colors ? JSON.stringify(fields.colors) : existing.colors,
      status: fields.status ?? existing.status,
    };

    await c.env.DB.prepare(
      `UPDATE cms_badge_campaigns SET
        slug = ?, title = ?, description = ?, template_url = ?, template_public_id = ?,
        photo_zone = ?, name_zone = ?, banner_url = ?, banner_public_id = ?, partners = ?,
        name_align = ?, name_mode = ?, name_font_scale = ?, frame_shape = ?, frame_style = ?,
        frame_color = ?, colors = ?, status = ?, updated_by = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(
        merged.slug, merged.title, merged.description, merged.templateUrl, merged.templatePublicId,
        merged.photoZone, merged.nameZone, merged.bannerUrl, merged.bannerPublicId, merged.partners,
        merged.nameAlign, merged.nameMode, merged.nameFontScale, merged.frameShape, merged.frameStyle,
        merged.frameColor, merged.colors, merged.status, updatedBy, now, id
      )
      .run();

    const row = await c.env.DB.prepare("SELECT * FROM cms_badge_campaigns WHERE id = ?").bind(id).first();
    return c.json(mapCampaign(row));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// 🔐 DELETE /:id — supprimer une campagne (remove)
badgeCampaignRouter.delete("/:id", ...requireAdmin, async (c) => {
  try {
    const id = c.req.param("id");
    const result = await c.env.DB.prepare("DELETE FROM cms_badge_campaigns WHERE id = ?").bind(id).run();
    if (!result.meta?.changes) return c.json({ message: "Campagne non trouvée" }, 404);
    return c.json({ success: true });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

/* ==================== Demandes de partenariat ==================== */

// 🌐 POST /public/:slug/partner-requests — submit (partnerCtrl)
// Rate-limiting par IP omis, upload de logo non porté (501) : voir en-tête du fichier.
badgeCampaignRouter.post("/public/:slug/partner-requests", async (c) => {
  try {
    const slug = c.req.param("slug");
    const campaign = await c.env.DB.prepare(
      "SELECT id FROM cms_badge_campaigns WHERE slug = ? AND status = 'PUBLISHED'"
    )
      .bind(slug)
      .first();
    if (!campaign) return c.json({ message: "Campagne non trouvée" }, 404);

    const contentType = c.req.header("content-type") || "";
    let structureName, email, phone, actionDescription, contribution;
    let logoUrl = null;
    let logoPublicId = null;

    if (contentType.includes("multipart/form-data")) {
      // L'original accepte un fichier "logo" (multer + upload Cloudinary).
      const body = await c.req.parseBody().catch(() => ({}));
      ({ structureName, email, phone, actionDescription, contribution } = body);

      const file = body?.logo;
      if (file instanceof File) {
        const LOGO_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/svg+xml"];
        if (!LOGO_MIME_TYPES.includes(file.type)) {
          return c.json({ message: "Le logo doit être une image (PNG, JPG, WebP ou SVG)" }, 400);
        }
        if (file.size > 10 * 1024 * 1024) {
          return c.json({ message: "Fichier trop volumineux (10 Mo maximum)" }, 400);
        }
        try {
          const uploaded = await uploadToCloudinary(c.env.CLOUDINARY_URL, file, {
            folder: "amp-benin/badge-partner-logos",
          });
          logoUrl = uploaded.secureUrl;
          logoPublicId = uploaded.publicId;
        } catch (uploadError) {
          console.error("❌ partner-requests (logo, Cloudinary) erreur :", uploadError);
          return c.json({ message: "Échec de l'upload du logo", error: uploadError.message }, 500);
        }
      }
    } else {
      const body = await c.req.json().catch(() => ({}));
      ({ structureName, email, phone, actionDescription, contribution } = body);
    }

    if (!structureName?.trim() || !email?.trim() || !phone?.trim() || !actionDescription?.trim() || !contribution?.trim()) {
      return c.json({ message: "Tous les champs sont obligatoires" }, 400);
    }
    if (!EMAIL_PATTERN.test(email.trim())) {
      return c.json({ message: "Adresse email invalide" }, 400);
    }

    const now = new Date().toISOString();
    const id = newId();
    await c.env.DB.prepare(
      `INSERT INTO cms_badge_partner_requests
        (id, campaign_id, structure_name, email, phone, action_description, contribution,
         logo_url, logo_public_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`
    )
      .bind(id, campaign.id, structureName.trim(), email.trim(), phone.trim(), actionDescription.trim(), contribution.trim(), logoUrl, logoPublicId, now, now)
      .run();

    return c.json({ message: "Votre demande a bien été envoyée. Nous revenons vers vous rapidement." }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

const buildPartnerRequestFilter = ({ q, campaignId, status }) => {
  const clauses = [];
  const params = [];
  if (campaignId) {
    clauses.push("campaign_id = ?");
    params.push(campaignId);
  }
  if (status && ["PENDING", "ACCEPTED", "REJECTED"].includes(status)) {
    clauses.push("status = ?");
    params.push(status);
  }
  if (q?.trim()) {
    const like = `%${escapeRegexForLike(q.trim())}%`;
    clauses.push("(structure_name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\')");
    params.push(like, like, like);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
};

// 🔐 GET /partner-requests — lister (list)
badgeCampaignRouter.get("/partner-requests", ...requireAdmin, async (c) => {
  try {
    const query = c.req.query();
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(query.limit) || 20));
    const { where, params } = buildPartnerRequestFilter(query);

    const total = (
      await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM cms_badge_partner_requests ${where}`)
        .bind(...params)
        .first()
    ).n;

    const rows = await c.env.DB.prepare(
      `SELECT * FROM cms_badge_partner_requests ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
      .bind(...params, limit, (page - 1) * limit)
      .all();

    const titleById = await campaignTitlesById(c, rows.results.map((r) => r.campaign_id));
    return c.json({
      items: rows.results.map((r) => mapPartnerRequest(r, titleById.get(r.campaign_id) || "Campagne supprimée")),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// 🔐 PATCH /partner-requests/:requestId — accepter/refuser (review)
badgeCampaignRouter.patch("/partner-requests/:requestId", ...requireAdmin, async (c) => {
  try {
    const requestId = c.req.param("requestId");
    const body = await c.req.json().catch(() => ({}));
    const { status } = body;
    if (!["ACCEPTED", "REJECTED"].includes(status)) {
      return c.json({ message: "Statut invalide" }, 400);
    }

    const request = await c.env.DB.prepare("SELECT * FROM cms_badge_partner_requests WHERE id = ?")
      .bind(requestId)
      .first();
    if (!request) return c.json({ message: "Demande introuvable" }, 404);

    if (status === "ACCEPTED" && request.status !== "ACCEPTED") {
      const campaign = await c.env.DB.prepare("SELECT partners FROM cms_badge_campaigns WHERE id = ?")
        .bind(request.campaign_id)
        .first();
      if (campaign) {
        const partners = JSON.parse(campaign.partners || "[]");
        partners.push({ name: request.structure_name, logoUrl: request.logo_url, websiteUrl: null });
        await c.env.DB.prepare("UPDATE cms_badge_campaigns SET partners = ?, updated_at = ? WHERE id = ?")
          .bind(JSON.stringify(partners), new Date().toISOString(), request.campaign_id)
          .run();
      }
    }

    const now = new Date().toISOString();
    await c.env.DB.prepare("UPDATE cms_badge_partner_requests SET status = ?, updated_at = ? WHERE id = ?")
      .bind(status, now, requestId)
      .run();

    const row = await c.env.DB.prepare("SELECT * FROM cms_badge_partner_requests WHERE id = ?")
      .bind(requestId)
      .first();
    return c.json(mapPartnerRequest(row));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// 🔐 DELETE /partner-requests/:requestId — supprimer (remove)
badgeCampaignRouter.delete("/partner-requests/:requestId", ...requireAdmin, async (c) => {
  try {
    const requestId = c.req.param("requestId");
    const result = await c.env.DB.prepare("DELETE FROM cms_badge_partner_requests WHERE id = ?")
      .bind(requestId)
      .run();
    if (!result.meta?.changes) return c.json({ message: "Demande introuvable" }, 404);
    return c.json({ success: true });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// 🔐 POST /partner-requests/send-email — envoi groupé (sendEmail)
badgeCampaignRouter.post("/partner-requests/send-email", ...requireAdmin, async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { subject, message } = body;
    if (!subject?.trim() || !message?.trim()) {
      return c.json({ message: "Objet et message sont obligatoires" }, 400);
    }

    const { where, params } = buildPartnerRequestFilter(body);
    const rows = await c.env.DB.prepare(`SELECT email FROM cms_badge_partner_requests ${where}`)
      .bind(...params)
      .all();
    if (rows.results.length === 0) {
      return c.json({ message: "Aucun destinataire pour ce filtre" }, 400);
    }

    const sent = await sendBulkEmail(c, rows.results.map((r) => r.email), subject.trim(), message.trim());
    return c.json({ success: true, sent, message: `Email envoyé à ${sent} personne(s) en copie cachée` });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

/* ==================== Participants ==================== */

// 🌐 POST /public/:slug/participants — submit (participantCtrl)
// Rate-limiting par IP omis : voir en-tête du fichier.
badgeCampaignRouter.post("/public/:slug/participants", async (c) => {
  try {
    const slug = c.req.param("slug");
    const campaign = await c.env.DB.prepare(
      "SELECT id FROM cms_badge_campaigns WHERE slug = ? AND status = 'PUBLISHED'"
    )
      .bind(slug)
      .first();
    if (!campaign) return c.json({ message: "Campagne non trouvée" }, 404);

    const body = await c.req.json().catch(() => ({}));
    const fields = {
      name: body.name?.trim() || "",
      email: body.email?.trim() || "",
      whatsapp: body.whatsapp?.trim() || "",
      countryCity: body.countryCity?.trim() || "",
    };
    if (!Object.values(fields).some(Boolean)) {
      return c.json({ message: "Renseignez au moins un champ, ou passez cette étape" }, 400);
    }
    if (fields.email && !EMAIL_PATTERN.test(fields.email)) {
      return c.json({ message: "Adresse email invalide" }, 400);
    }

    const now = new Date().toISOString();
    const id = newId();
    await c.env.DB.prepare(
      `INSERT INTO cms_badge_participants (id, campaign_id, name, email, whatsapp, country_city, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, campaign.id, fields.name, fields.email, fields.whatsapp, fields.countryCity, now, now)
      .run();

    return c.json({ message: "Merci ! Votre badge est prêt." }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

const buildParticipantFilter = ({ q, campaignId }) => {
  const clauses = [];
  const params = [];
  if (campaignId) {
    clauses.push("campaign_id = ?");
    params.push(campaignId);
  }
  if (q?.trim()) {
    const like = `%${escapeRegexForLike(q.trim())}%`;
    clauses.push("(name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR whatsapp LIKE ? ESCAPE '\\' OR country_city LIKE ? ESCAPE '\\')");
    params.push(like, like, like, like);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
};

// 🔐 GET /participants — lister (list)
badgeCampaignRouter.get("/participants", ...requireAdmin, async (c) => {
  try {
    const query = c.req.query();
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(query.limit) || 20));
    const { where, params } = buildParticipantFilter(query);

    const total = (
      await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM cms_badge_participants ${where}`)
        .bind(...params)
        .first()
    ).n;

    const rows = await c.env.DB.prepare(
      `SELECT * FROM cms_badge_participants ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
      .bind(...params, limit, (page - 1) * limit)
      .all();

    const titleById = await campaignTitlesById(c, rows.results.map((r) => r.campaign_id));
    return c.json({
      items: rows.results.map((r) => mapParticipant(r, titleById.get(r.campaign_id) || "Campagne supprimée")),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// 🔐 DELETE /participants/:id — supprimer (remove)
badgeCampaignRouter.delete("/participants/:id", ...requireAdmin, async (c) => {
  try {
    const id = c.req.param("id");
    const result = await c.env.DB.prepare("DELETE FROM cms_badge_participants WHERE id = ?").bind(id).run();
    if (!result.meta?.changes) return c.json({ message: "Inscription introuvable" }, 404);
    return c.json({ success: true });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// 🔐 POST /participants/send-email — envoi groupé (sendEmail)
badgeCampaignRouter.post("/participants/send-email", ...requireAdmin, async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { subject, message } = body;
    if (!subject?.trim() || !message?.trim()) {
      return c.json({ message: "Objet et message sont obligatoires" }, 400);
    }

    const { where, params } = buildParticipantFilter(body);
    const rows = await c.env.DB.prepare(`SELECT email FROM cms_badge_participants ${where}`)
      .bind(...params)
      .all();
    if (rows.results.length === 0) {
      return c.json({ message: "Aucun destinataire pour ce filtre" }, 400);
    }

    const sent = await sendBulkEmail(c, rows.results.map((r) => r.email), subject.trim(), message.trim());
    return c.json({ success: true, sent, message: `Email envoyé à ${sent} personne(s) en copie cachée` });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

export { badgeCampaignRouter };
