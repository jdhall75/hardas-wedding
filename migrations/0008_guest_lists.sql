-- Named guest lists. A list is uploaded once (with a name that is unique within the event) and
-- then chosen, from a dropdown, by each function that has assigned seats.
--
--   guest_lists   one row per uploaded list: its name and when it was created
--   guests        belong to a list (list_id) instead of to a function (function_id)
--   functions     list_id: the list a seated function uses (NULL = the event's main list)
--   events        main_list_id: the list used when the event has no schedule, and by any seated
--                 function that has none chosen
--
-- Existing data keeps working: every function that had its own seating list gets a list named for
-- the function and keeps using it; the old single list (function 0) becomes "Main list", and seated
-- functions that had none keep falling back to it. Guest ids do not change, so printed QR codes
-- and guest links are unaffected. Existing lists show the day this migration ran as their created date.

CREATE TABLE guest_lists (
    id          INTEGER PRIMARY KEY,
    event       TEXT NOT NULL,
    name        TEXT NOT NULL,               -- as typed: "Rohan's family"
    name_key    TEXT NOT NULL,               -- lower-case, single-spaced: the uniqueness key
    created_at  INTEGER NOT NULL,            -- ms since epoch (UTC)
    old_function_id INTEGER,                 -- only while this migration runs: which function's guests the list came from
    UNIQUE (event, name_key)
);

-- One list per (event, old function id) that has guests. A function's list takes the function's
-- name, unless another function in the event has the same name or it is "Main list": then the id is added.
INSERT INTO guest_lists (event, name, name_key, created_at, old_function_id)
SELECT event, name, lower(trim(name)), created_at, function_id FROM (
  SELECT g.event AS event, g.function_id AS function_id,
         CASE WHEN g.function_id = 0 THEN 'Main list'
              WHEN f.name IS NULL THEN 'List ' || g.function_id
              WHEN lower(trim(f.name)) = 'main list'
                OR (SELECT COUNT(*) FROM functions o WHERE o.event = f.event AND lower(trim(o.name)) = lower(trim(f.name))) > 1
                THEN f.name || ' #' || g.function_id
              ELSE f.name END AS name,
         CAST(strftime('%s', 'now') AS INTEGER) * 1000 AS created_at
  FROM (SELECT DISTINCT event, function_id FROM guests) g
  LEFT JOIN functions f ON f.event = g.event AND f.id = g.function_id
);

ALTER TABLE functions ADD COLUMN list_id INTEGER;
ALTER TABLE events ADD COLUMN main_list_id INTEGER;

-- Each seated function that had its own guests uses the list made from them. The old function-0 list is the main list.
UPDATE functions SET list_id = (
    SELECT l.id FROM guest_lists l WHERE l.event = functions.event AND l.old_function_id = functions.id)
WHERE seating = 1;
UPDATE events SET main_list_id = (
    SELECT l.id FROM guest_lists l WHERE l.event = events.event AND l.old_function_id = 0);

-- guests: list_id replaces function_id (same rows, same ids)
CREATE TABLE guests_new (
    id            INTEGER PRIMARY KEY,
    event         TEXT NOT NULL,
    list_id       INTEGER NOT NULL,
    display_name  TEXT NOT NULL,
    search_key    TEXT NOT NULL,
    table_name    TEXT NOT NULL,
    seat          TEXT,
    party         TEXT,
    UNIQUE (list_id, search_key)
);
INSERT INTO guests_new (id, event, list_id, display_name, search_key, table_name, seat, party)
SELECT g.id, g.event,
       (SELECT l.id FROM guest_lists l WHERE l.event = g.event AND l.old_function_id = g.function_id),
       g.display_name, g.search_key, g.table_name, g.seat, g.party
FROM guests g;
DROP TABLE guests;
ALTER TABLE guests_new RENAME TO guests;
CREATE INDEX idx_guests_list_key ON guests (list_id, search_key);
CREATE INDEX idx_guests_event ON guests (event);

ALTER TABLE guest_lists DROP COLUMN old_function_id;
