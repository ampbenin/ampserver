CREATE TABLE contactforms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  location TEXT NOT NULL,
  whatsapp TEXT,
  destination TEXT NOT NULL,
  institution TEXT,
  message TEXT NOT NULL,
  handled INTEGER NOT NULL DEFAULT 0,
  handled_by TEXT,
  handled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE newsletters (
  id TEXT PRIMARY KEY,
  fullname TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  alert_type TEXT NOT NULL DEFAULT 'journalier',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE members (
  id TEXT PRIMARY KEY,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  country_city TEXT NOT NULL,
  other_country TEXT,
  dob TEXT,
  gender TEXT,
  other_gender TEXT,
  role TEXT,
  availability TEXT,
  interests TEXT,
  other_interest TEXT,
  motivation TEXT NOT NULL,
  consent INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  handled_by TEXT,
  handled_at TEXT,
  created_at TEXT NOT NULL
);
