#!/usr/bin/env python3
"""Build public/transit/bayarea-live-stops.json: recorder stop id -> map station.

The recorder (worker/) stores BART's own GTFS-RT, whose stop ids are BART's
platform ids (M90-2), and 511's trip updates, whose stop ids are each
operator's 511 GTFS ids. The review (src/lib/liveTimes.ts) uses this map to
lay the recorded times over the published timetable.

Run:  SF511_API_KEY=... python3 scripts/build_live_stops.py
"""
from __future__ import annotations

import csv
import io
import json
import os
import sys
import urllib.request
import zipfile

from build_transit_network import FEEDS, MATCH_M, ROOT, STATIONS, dist_m, read_feed

OUT = ROOT / 'public/transit/bayarea-live-stops.json'
BART_GTFS = 'https://www.bart.gov/dev/schedules/google_transit.zip'
LIVE_OPS = ['SF', 'CT', 'SC', 'SB']  # 511 operators the recorder keeps


def match(rows, mine):
    out = {}
    for s in rows:
        lat, lon = float(s['stop_lat'] or 0), float(s['stop_lon'] or 0)
        best, bd = None, MATCH_M
        for m in mine:
            d = dist_m(lat, lon, m['lat'], m['lon'])
            if d < bd:
                best, bd = m['id'], d
        if best:
            out[s['stop_id']] = best
    return out


def main():
    key = os.environ.get('SF511_API_KEY', '')
    if not key:
        sys.exit('set SF511_API_KEY')
    stations = json.load(open(STATIONS))
    out = {}
    req = urllib.request.Request(BART_GTFS, headers={'User-Agent': 'curl/8'})
    with urllib.request.urlopen(req, timeout=180) as res:
        z = zipfile.ZipFile(io.BytesIO(res.read()))
    rows = csv.DictReader(io.TextIOWrapper(z.open('stops.txt'), encoding='utf-8-sig'))
    out['BART'] = match(rows, [s for s in stations if 'BART' in s['systems']])
    for op in LIVE_OPS:
        system = FEEDS[op][0]
        open_file = read_feed(op, None, key)
        out[op] = match(csv.DictReader(open_file('stops.txt')), [s for s in stations if system in s['systems']])
    for k, v in out.items():
        print(f'{k}: {len(v)} stops -> {len(set(v.values()))} stations')
    json.dump(out, open(OUT, 'w'), separators=(',', ':'), sort_keys=True)


if __name__ == '__main__':
    main()
