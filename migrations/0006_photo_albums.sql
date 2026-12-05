-- Photo albums: each photo can be filed under a function by hand.
-- function_id NULL = automatic (the function running when it was taken, by taken_at).
-- Safe to apply before the code that uses it: every existing photo stays automatic.
ALTER TABLE photos ADD COLUMN function_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_photos_album ON photos (event, function_id);

-- Each function's photo window: from its start to ends_at (NULL = 6 hours, or the next
-- function's start if sooner). Photos taken outside every window are "Unsorted".
ALTER TABLE functions ADD COLUMN ends_at INTEGER;
