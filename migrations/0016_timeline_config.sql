-- The owner's timeline settings (edited in the super admin at /super): how many days before
-- an event each step should happen, how invitations and printers shift them, and the printers.
-- One row, id 1. No row = the built-in defaults in static/shared/timeline.js.
CREATE TABLE IF NOT EXISTS timeline_config (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    json       TEXT    NOT NULL,        -- the whole resolved config
    updated_at INTEGER NOT NULL         -- ms since epoch
);
