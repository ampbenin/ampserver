-- Port du module CMS "badge campaigns" (Express: controllers/cms/badgeCampaignController.js,
-- controllers/cms/badgeParticipantController.js, controllers/cms/badgePartnerRequestController.js,
-- models/cms/BadgeCampaign.js, models/cms/BadgeParticipant.js, models/cms/BadgePartnerRequest.js).
-- Campagne de badge en ligne (gabarit image + zones photo/nom en %), avec
-- inscriptions de participants et demandes de partenariat publiques.
-- Les sous-objets Mongoose (photoZone, nameZone, colors, partners) sont stockés
-- en JSON stringifié (TEXT), comme pour cms_pages/cms_campaigns (migration 0011).

CREATE TABLE IF NOT EXISTS cms_badge_campaigns (
  id TEXT PRIMARY KEY, -- équivalent _id Mongo, uuid sans tirets
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',

  template_url TEXT NOT NULL,
  template_public_id TEXT,

  photo_zone TEXT NOT NULL, -- JSON { x, y, w, h } (0-100)
  name_zone TEXT NOT NULL, -- JSON { x, y, w, h } (0-100)

  banner_url TEXT,
  banner_public_id TEXT,

  partners TEXT NOT NULL DEFAULT '[]', -- JSON [{ name, logoUrl, websiteUrl }]

  name_align TEXT NOT NULL DEFAULT 'center', -- left | center | right
  name_mode TEXT NOT NULL DEFAULT 'required', -- required | optional | disabled
  name_font_scale INTEGER NOT NULL DEFAULT 100, -- 40-150

  stats_views INTEGER NOT NULL DEFAULT 0,
  stats_downloads INTEGER NOT NULL DEFAULT 0,

  frame_shape TEXT NOT NULL DEFAULT 'square', -- square | circle
  frame_style TEXT NOT NULL DEFAULT 'none', -- none | simple | double | or | argent | ombre
  frame_color TEXT NOT NULL DEFAULT '#1B4332',

  colors TEXT NOT NULL DEFAULT '{"accent":"#1B4332","nameText":"#FFFFFF"}', -- JSON { accent, nameText }

  status TEXT NOT NULL DEFAULT 'DRAFT', -- DRAFT | PUBLISHED

  updated_by TEXT, -- id gestionamp_users (texte, pas de FK cross-domaine)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cms_badge_participants (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  whatsapp TEXT NOT NULL DEFAULT '',
  country_city TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cms_badge_participants_campaign_id ON cms_badge_participants (campaign_id);

CREATE TABLE IF NOT EXISTS cms_badge_partner_requests (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  structure_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  action_description TEXT NOT NULL,
  contribution TEXT NOT NULL,
  logo_url TEXT,
  logo_public_id TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | ACCEPTED | REJECTED
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cms_badge_partner_requests_campaign_id ON cms_badge_partner_requests (campaign_id);
