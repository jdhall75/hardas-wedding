-- Errors reported by guests' phones (e.g. a photo that couldn't be saved), so they can be
-- read with a simple query as well as in the Worker logs. Kept small: newest 500 per event.
CREATE TABLE IF NOT EXISTS client_errors (
    id      INTEGER PRIMARY KEY,
    event   TEXT NOT NULL,
    at      INTEGER NOT NULL,
    message TEXT NOT NULL,
    ua      TEXT
);
CREATE INDEX IF NOT EXISTS idx_client_errors ON client_errors (event, at DESC);
