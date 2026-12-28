-- Schéma D1 (SQLite) pour l'API ArtSpace — persistant, gratuit, sans sommeil.
CREATE TABLE IF NOT EXISTS profiles (
  handle TEXT PRIMARY KEY,
  email_hash TEXT UNIQUE,
  pseudo TEXT DEFAULT '',
  domaine TEXT DEFAULT 'autre',
  villages TEXT DEFAULT '[]',
  bio TEXT DEFAULT '',
  liens TEXT DEFAULT '[]',
  statut_pro TEXT DEFAULT '',
  pubkey TEXT DEFAULT '{}',
  last_seen TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY,
  sha256 TEXT,
  size INTEGER DEFAULT 0,
  kind TEXT DEFAULT 'autre',
  title TEXT DEFAULT '',
  uploader_handle TEXT,
  created TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  handle TEXT,
  title TEXT DEFAULT '',
  type TEXT DEFAULT 'texte',
  desc TEXT DEFAULT '',
  media_url TEXT,
  ts INTEGER DEFAULT 0,
  created TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post TEXT,
  handle TEXT,
  text TEXT DEFAULT '',
  ts INTEGER DEFAULT 0,
  created TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS support (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  handle TEXT DEFAULT '',
  email_hash TEXT,
  subject TEXT DEFAULT '',
  message TEXT DEFAULT '',
  created TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_media_title ON media(title);
CREATE INDEX IF NOT EXISTS idx_profiles_pseudo ON profiles(pseudo);
CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post);
