-- A seat points at a real table. Until now seats.table_name was free text that had to match a
-- seating_tables row by name; now seats.table_id references it, so a table is one row with a
-- size, a seat can't name a table that doesn't exist, and renaming a table is one edit.

-- 1. Every table named on a seat gets a seating_tables row (CSV lists created tables only as
--    names). Size: the default seats per table, grown to fit who's there and the highest seat number.
INSERT OR IGNORE INTO seating_tables (event, function_id, name, name_key, size)
SELECT s.event, s.function_id, MIN(s.table_name), lower(trim(s.table_name)),
       MIN(100, MAX(COUNT(*),
                    COALESCE(MAX(CASE WHEN s.seat <> '' AND s.seat NOT GLOB '*[^0-9]*' AND length(s.seat) <= 3 THEN CAST(s.seat AS INTEGER) END), 0),
                    COALESCE((SELECT f.table_size FROM functions f WHERE f.event = s.event AND f.id = s.function_id),
                             (SELECT e.table_size FROM events e WHERE e.event = s.event), 0),
                    1))
FROM seats s
GROUP BY s.event, s.function_id, lower(trim(s.table_name));

-- 2. Rebuild seats with table_id in place of table_name.
CREATE TABLE seats_new (
    person_id    INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    event        TEXT    NOT NULL,
    function_id  INTEGER NOT NULL DEFAULT 0,
    table_id     INTEGER NOT NULL REFERENCES seating_tables(id),   -- a table can't be removed while anyone sits at it
    seat         TEXT,
    PRIMARY KEY (person_id, function_id)
);
INSERT INTO seats_new (person_id, event, function_id, table_id, seat)
SELECT s.person_id, s.event, s.function_id, t.id, s.seat
FROM seats s
JOIN seating_tables t ON t.event = s.event AND t.function_id = s.function_id AND t.name_key = lower(trim(s.table_name));
DROP TABLE seats;
ALTER TABLE seats_new RENAME TO seats;
CREATE INDEX idx_seats_table ON seats (event, function_id, table_id);
