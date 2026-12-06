-- One guest list. `people` (with their household) is the master list everything hangs off:
-- invites, RSVPs, and now seating. A seat is just a fact about a person for one function:
--   seats (person_id, function_id) -> table_name, seat
-- The separate `guests` table (a second list of names that had to be kept in step with `people`)
-- is gone. Guests who were only ever on a seating CSV become people on the master list, each in
-- a household named after their party (or after themselves when they had none).

CREATE TABLE IF NOT EXISTS seats (
    person_id    INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    event        TEXT    NOT NULL,                 -- repeated from the person so a guest search never needs a join to filter
    function_id  INTEGER NOT NULL DEFAULT 0,       -- 0 = the event, when it has no schedule
    table_name   TEXT    NOT NULL,
    seat         TEXT,                             -- "3" = numbered slot 3; free text for older CSV lists
    PRIMARY KEY (person_id, function_id)
);
CREATE INDEX IF NOT EXISTS idx_seats_table ON seats (event, function_id, table_name);

-- 1. Households for seated names that aren't on the master list yet (one per party).
INSERT OR IGNORE INTO households (event, name, name_key, rsvp_token, created_at)
SELECT g.event,
       MIN(COALESCE(NULLIF(trim(g.party), ''), g.display_name)),
       lower(COALESCE(NULLIF(trim(g.party), ''), g.display_name)),
       lower(hex(randomblob(10))),
       CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM guests g
WHERE NOT EXISTS (SELECT 1 FROM people p WHERE p.event = g.event AND p.search_key = g.search_key)
GROUP BY g.event, lower(COALESCE(NULLIF(trim(g.party), ''), g.display_name));

-- 2. Those names become people.
INSERT OR IGNORE INTO people (event, household_id, name, search_key, position)
SELECT g.event, h.id, g.display_name, g.search_key, 0
FROM guests g
JOIN households h ON h.event = g.event AND h.name_key = lower(COALESCE(NULLIF(trim(g.party), ''), g.display_name))
WHERE NOT EXISTS (SELECT 1 FROM people p WHERE p.event = g.event AND p.search_key = g.search_key)
ORDER BY g.id;

-- 3. Every seat moves over, matched to its person by name.
INSERT OR IGNORE INTO seats (person_id, event, function_id, table_name, seat)
SELECT p.id, g.event, g.function_id, g.table_name, g.seat
FROM guests g JOIN people p ON p.event = g.event AND p.search_key = g.search_key;

-- 4. The second list and the triggers that kept it in step are no longer needed
--    (a person's seats go with them through ON DELETE CASCADE; names live only on the person).
DROP TRIGGER IF EXISTS people_seat_delete;
DROP TRIGGER IF EXISTS people_seat_rename;
DROP TABLE guests;
