-- Invite-only functions ("family only"): a function can be for invited households only.
-- Everyone is asked about the other functions on their RSVP; an invite-only one is asked
-- only of the households listed for it in household_functions.

ALTER TABLE functions ADD COLUMN invite_only INTEGER NOT NULL DEFAULT 0;   -- 1 = only households invited to it

CREATE TABLE IF NOT EXISTS household_functions (
    household_id  INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    function_id   INTEGER NOT NULL,
    PRIMARY KEY (household_id, function_id)
);
CREATE INDEX IF NOT EXISTS idx_household_functions_fn ON household_functions (function_id);
