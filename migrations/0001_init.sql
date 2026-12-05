-- One row per guest. `event` lets one deployment serve multiple weddings
-- (the QR code encodes /?e=<event>).
CREATE TABLE IF NOT EXISTS guests (
    id            INTEGER PRIMARY KEY,
    event         TEXT NOT NULL,
    display_name  TEXT NOT NULL,          -- "Mary-Kate O'Brien" as printed
    search_key    TEXT NOT NULL,          -- normalized: "mary kate obrien"
    table_name    TEXT NOT NULL,          -- "Table 7" / "Magnolia"
    seat          TEXT,                   -- optional seat number
    party         TEXT,                   -- optional household/party label
    UNIQUE (event, search_key)
);

CREATE INDEX IF NOT EXISTS idx_guests_event_key ON guests (event, search_key);
