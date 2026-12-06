-- RSVPs (phase 2 of the guest lifecycle). Each household answers at its own link
-- (/r/<households.rsvp_token>): for each person, yes or no to each function, a meal,
-- dietary needs; plus any plus-ones they bring; and a note to the hosts.

-- Event-wide RSVP settings
ALTER TABLE events ADD COLUMN rsvp_deadline TEXT;   -- 'YYYY-MM-DD': the last day to reply, in the event's time zone
ALTER TABLE events ADD COLUMN meals TEXT;           -- JSON list of meal choices, e.g. ["Chicken","Fish","Vegetarian"]; NULL = don't ask

-- When the household last replied, and what they wrote to the hosts
ALTER TABLE households ADD COLUMN rsvp_at INTEGER;  -- ms; NULL = no reply yet
ALTER TABLE households ADD COLUMN rsvp_note TEXT;

-- People: invited by the hosts, or a plus-one the household added on the RSVP
ALTER TABLE people ADD COLUMN kind TEXT NOT NULL DEFAULT 'invited';   -- 'invited' | 'plus_one'
ALTER TABLE people ADD COLUMN meal TEXT;
ALTER TABLE people ADD COLUMN dietary TEXT;

-- One answer per person per function (function_id 0 = "the event", when it has no schedule)
CREATE TABLE IF NOT EXISTS rsvps (
    person_id    INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    function_id  INTEGER NOT NULL,
    attending    INTEGER NOT NULL,                 -- 1 yes, 0 no
    PRIMARY KEY (person_id, function_id)
);
