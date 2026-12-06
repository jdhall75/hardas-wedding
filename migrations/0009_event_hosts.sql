-- Who guests share photos with, as guests would say it ("Maya & Theo"). The event's
-- title ("Maya & Theo's Wedding") heads the pages; hosts fills "Send to …", overlays and so on.
ALTER TABLE events ADD COLUMN hosts TEXT;
