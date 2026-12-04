-- HugeCloud metadata (Cloudflare D1). Idempotent: safe to apply repeatedly.
CREATE TABLE IF NOT EXISTS users (
  telegram_id INTEGER PRIMARY KEY,
  is_pro      INTEGER NOT NULL DEFAULT 0 CHECK (is_pro IN (0, 1)),
  created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS folders (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
  parent_id  INTEGER REFERENCES folders(id) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  is_private INTEGER NOT NULL DEFAULT 0 CHECK (is_private IN (0, 1))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_folders_user_parent_name ON folders(user_id, IFNULL(parent_id, 0), name);
CREATE INDEX IF NOT EXISTS idx_folders_user ON folders(user_id, parent_id);

CREATE TABLE IF NOT EXISTS files (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
  folder_id      INTEGER REFERENCES folders(id) ON DELETE SET NULL,
  file_id        TEXT    NOT NULL,
  file_unique_id TEXT    NOT NULL,
  name           TEXT    NOT NULL,
  mime_type      TEXT,
  size_bytes     INTEGER NOT NULL DEFAULT 0,
  media_type     TEXT    NOT NULL,
  -- Where the original message lives: the 20 MB+ bridge reads it over MTProto.
  chat_id        INTEGER,
  message_id     INTEGER,
  created_at     INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_files_user_unique ON files(user_id, file_unique_id);
CREATE INDEX IF NOT EXISTS idx_files_folder ON files(folder_id);
-- Keyset pagination: newest first, overall and per folder.
CREATE INDEX IF NOT EXISTS idx_files_user_page ON files(user_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_files_folder_page ON files(user_id, folder_id, created_at, id);
DROP INDEX IF EXISTS idx_files_user_created;
DROP INDEX IF EXISTS idx_files_user_folder;
CREATE INDEX IF NOT EXISTS idx_files_user_name ON files(user_id, name COLLATE NOCASE);

-- Telegram's own small preview of a file, for the Mini App grid.
CREATE TABLE IF NOT EXISTS file_thumbs (
  file_id       INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  thumb_file_id TEXT NOT NULL
);

-- Files per folder, kept by triggers: listing folders must not scan every file.
CREATE TABLE IF NOT EXISTS folder_counts (
  folder_id INTEGER PRIMARY KEY,
  n         INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS trg_files_count_insert AFTER INSERT ON files WHEN NEW.folder_id IS NOT NULL
BEGIN
  INSERT INTO folder_counts (folder_id, n) VALUES (NEW.folder_id, 1)
  ON CONFLICT (folder_id) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_files_count_delete AFTER DELETE ON files WHEN OLD.folder_id IS NOT NULL
BEGIN
  UPDATE folder_counts SET n = n - 1 WHERE folder_id = OLD.folder_id;
END;
CREATE TRIGGER IF NOT EXISTS trg_files_count_move AFTER UPDATE OF folder_id ON files WHEN OLD.folder_id IS NOT NEW.folder_id
BEGIN
  UPDATE folder_counts SET n = n - 1 WHERE folder_id = OLD.folder_id;
  INSERT INTO folder_counts (folder_id, n) SELECT NEW.folder_id, 1 WHERE NEW.folder_id IS NOT NULL
  ON CONFLICT (folder_id) DO UPDATE SET n = n + 1;
END;
INSERT OR REPLACE INTO folder_counts (folder_id, n)
  SELECT folder_id, COUNT(*) FROM files WHERE folder_id IS NOT NULL GROUP BY folder_id;

-- Telegram Stars receipts; the charge id is required for refunds.
CREATE TABLE IF NOT EXISTS payments (
  charge_id  TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
  amount     INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id);
