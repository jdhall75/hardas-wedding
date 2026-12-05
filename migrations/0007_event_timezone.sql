-- The event's own time zone (IANA name, e.g. America/Los_Angeles). Admin shows and takes
-- every time in it, whatever device is used. NULL: the admin device's own zone.
ALTER TABLE events ADD COLUMN tz TEXT;
