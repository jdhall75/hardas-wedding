-- Phase 4: seating from RSVPs. Tables are real things with a size, and each has numbered seats
-- (slots) the hosts drop the people who said yes into.
--   seating_tables   the tables of one function: name and how many seats
--   guests.person_id a seat on the guest-facing list (`guests`, what guests search) placed from the
--                    plan; the seat number is guests.seat ("3" = slot 3). Rows without person_id
--                    came from a CSV or "Manage guests" and show in the plan too.

ALTER TABLE guests ADD COLUMN person_id INTEGER;                  -- people.id when placed from the plan
CREATE INDEX IF NOT EXISTS idx_guests_person ON guests (person_id, function_id);

-- Default seats per table for new tables (the function's; the event's when there is no schedule)
ALTER TABLE functions ADD COLUMN table_size INTEGER;
ALTER TABLE events ADD COLUMN table_size INTEGER;

CREATE TABLE IF NOT EXISTS seating_tables (
    id           INTEGER PRIMARY KEY,
    event        TEXT    NOT NULL,
    function_id  INTEGER NOT NULL DEFAULT 0,     -- 0 = the event, when it has no schedule
    name         TEXT    NOT NULL,
    name_key     TEXT    NOT NULL,               -- "table 3": tables are the same however they're typed
    size         INTEGER NOT NULL,               -- seats at this table
    UNIQUE (event, function_id, name_key)
);

-- Keep a placed guest in step with the person: removing a person (or their household) removes
-- their seat; renaming them renames the seat. OR IGNORE: if the new name already exists on that
-- list, the seat keeps the old name rather than failing the edit.
CREATE TRIGGER IF NOT EXISTS people_seat_delete AFTER DELETE ON people
BEGIN
    DELETE FROM guests WHERE person_id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS people_seat_rename AFTER UPDATE OF name, search_key ON people
BEGIN
    UPDATE OR IGNORE guests SET display_name = NEW.name, search_key = NEW.search_key WHERE person_id = NEW.id;
END;
