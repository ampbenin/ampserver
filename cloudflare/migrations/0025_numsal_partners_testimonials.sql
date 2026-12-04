-- Port de models/numsal/NumsalPartner.js et NumsalTestimonial.js (Mongoose) vers D1.

CREATE TABLE IF NOT EXISTS numsal_partners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  logo_url TEXT NOT NULL DEFAULT '',
  website_url TEXT NOT NULL DEFAULT '',
  "order" INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS numsal_testimonials (
  id TEXT PRIMARY KEY,
  full_name TEXT NOT NULL,
  contact TEXT NOT NULL,
  photo_url TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | PUBLISHED | REJECTED
  "order" INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
