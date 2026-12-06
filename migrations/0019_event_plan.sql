-- What the host told us when setting up the event, so the planning timeline can be worked out
-- (and shown again) from it: the kind of event, its date, and how invitations go out.
ALTER TABLE events ADD COLUMN type TEXT;            -- a key of the timeline's event types ("wedding", "shower", ...); NULL = not said
ALTER TABLE events ADD COLUMN event_date TEXT;      -- 'YYYY-MM-DD': the event's own day (its first day, for a multi-day event)
ALTER TABLE events ADD COLUMN invite_medium TEXT;   -- 'electronic' | 'physical' | 'both'
ALTER TABLE events ADD COLUMN invite_style TEXT;    -- an invitation style id (hosts pick a style, never a printer)
