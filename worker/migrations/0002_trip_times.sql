-- Each recorded train's final time at each stop (its last prediction before it
-- got there), boiled down from the raw polls. Raw polls are dropped after a few
-- days; these stay 30 days, and forever on days a saved round or keep holds.
CREATE TABLE trip_times (
  source TEXT NOT NULL,
  day TEXT NOT NULL,           -- Pacific date, YYYY-MM-DD
  feed TEXT NOT NULL,          -- 'bart' | '511'
  part TEXT NOT NULL,          -- trips grouped by start hour, so a row stays far under D1's 2 MB
  trips INTEGER NOT NULL,
  bytes INTEGER NOT NULL,      -- gzipped size
  data BLOB NOT NULL,          -- gzipped JSON TimedTrip[]
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (source, day, feed, part)
);
