-- Per-event guest access token. Embedded in the QR URL as ?token=...
-- Generated on first upload; kept across re-uploads; rotate via /api/admin/rotate-token.
CREATE TABLE IF NOT EXISTS events (
    event        TEXT PRIMARY KEY,
    guest_token  TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
