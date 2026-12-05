import { describe, expect, it } from "vitest";
import {
  applyLive,
  fetchLiveTrips,
  observedTrips,
  type LiveDay,
} from "./liveTimes";
import {
  dayTimetable,
  earliestArrivals,
  type NetworkFile,
} from "./transitNetwork";

const pts = [
  { id: "A", lat: 37.8, lon: -122.3 },
  { id: "B", lat: 37.81, lon: -122.3 },
  { id: "C", lat: 37.82, lon: -122.3 },
];
const net: NetworkFile = {
  v: 1,
  built: "2026-11-28",
  firstDay: "2026-11-28",
  days: 3,
  stations: ["A", "B", "C"],
  services: ["111"],
  patterns: [
    {
      route: "VTA Orange Line",
      stops: [0, 1, 2],
      shapes: [[0, 120, 240]],
      trips: [
        [0, 36_000, 0],
        [0, 36_600, 0],
      ],
    },
  ],
};
const MIDNIGHT = 1_795_939_200; // 2026-11-29 00:00 Pacific, unix seconds
const stops = { SC: { a: "A", b: "B", c: "C", b2: "B" } };
const day = (trips: LiveDay["trips"]): LiveDay => ({
  date: "2026-11-29",
  trips,
  stops,
});

describe("live train times", () => {
  it("keeps the last prediction for each stop and drops skipped stops", () => {
    const trips = observedTrips([
      {
        feed: "511",
        rows: [
          {
            trips: [
              {
                id: "SC:1",
                route: "SC:Orange Line",
                stops: [
                  { stop: "a", arr: 100, dep: null },
                  { stop: "b", arr: 200, dep: 210 },
                  { stop: "c", arr: 300, dep: null },
                ],
              },
            ],
          },
          {
            trips: [
              {
                id: "SC:1",
                route: "SC:Orange Line",
                stops: [
                  { stop: "b", arr: 230, dep: 240 },
                  { stop: "c", arr: 330, dep: null, skipped: true },
                ],
              },
            ],
          },
        ],
      },
      {
        feed: "bart",
        rows: [
          {
            trips: [
              {
                id: "77",
                route: "",
                stops: [{ stop: "M90-2", arr: 5, dep: 6 }],
              },
            ],
          },
        ],
      },
    ]);
    expect(trips).toEqual([
      {
        id: "SC:1",
        op: "SC",
        route: "Orange Line",
        stops: [
          ["a", 100],
          ["b", 240],
        ],
      },
      { id: "77", op: "BART", route: "", stops: [["M90-2", 6]] },
    ]);
  });

  it("retimes the matching published run and shifts its uncaught stops by the last delay", () => {
    const tt = dayTimetable(net, "2026-11-29", pts)!;
    const {
      tt: lt,
      matched,
      added,
    } = applyLive(
      tt,
      day([
        {
          id: "SC:1",
          op: "SC",
          route: "Orange Line",
          stops: [
            ["a", MIDNIGHT + 36_180],
            ["b", MIDNIGHT + 36_330],
          ],
        },
      ]),
    );
    expect([matched, added]).toEqual([1, 0]);
    const a = earliestArrivals(lt, pts[0], 36_060);
    expect(a.arr[2]).toBe(36_330 + 120); // C: 10:04 published, 3.5 min late like B
    // the 10:10 run wasn't caught, so it keeps its published times
    expect(earliestArrivals(lt, pts[0], 36_300).arr[2]).toBe(36_840);
    // without the recorder the 10:00 run is gone by 10:01
    expect(earliestArrivals(tt, pts[0], 36_060).arr[2]).toBe(36_840);
  });

  it("adds recorded trains the published timetable lacks, including other lines through the same stations", () => {
    const tt = dayTimetable(net, "2026-11-29", pts)!;
    const {
      tt: lt,
      matched,
      added,
    } = applyLive(
      tt,
      day([
        {
          id: "SC:9",
          op: "SC",
          route: "Orange Line",
          stops: [
            ["a", MIDNIGHT + 43_200],
            ["c", MIDNIGHT + 43_500],
          ],
        },
        {
          id: "SC:8",
          op: "SC",
          route: "Blue Line",
          stops: [
            ["a", MIDNIGHT + 36_060],
            ["b2", MIDNIGHT + 36_200],
          ],
        },
      ]),
    );
    expect([matched, added]).toEqual([0, 2]);
    expect(lt.tripRoute.slice(-2)).toEqual([
      "VTA Orange Line",
      "VTA Blue Line",
    ]);
    expect(earliestArrivals(lt, pts[0], 43_000).arr[2]).toBe(43_500);
  });

  it("drops a run 511 flagged cancelled that never ran, but not a BART one", () => {
    const tt = dayTimetable(net, "2026-11-29", pts)!;
    const { tt: lt, dropped } = applyLive(
      tt,
      day([
        {
          id: "SC:2",
          op: "SC",
          route: "Orange Line",
          stops: [],
          start: "10:10:00",
          cancelled: true,
        },
      ]),
    );
    expect(dropped).toBe(1);
    expect([...lt.dep]).toEqual([36_000, 36_120]);
    expect(
      applyLive(
        tt,
        day([
          {
            id: "9",
            op: "BART",
            route: "",
            stops: [],
            start: "10:10:00",
            cancelled: true,
          },
        ]),
      ).dropped,
    ).toBe(0);
  });

  it("drops a missed run only when the recorder caught that line on both sides of it", () => {
    const three: NetworkFile = {
      ...net,
      patterns: [
        {
          ...net.patterns[0],
          trips: [
            [0, 36_000, 0],
            [0, 36_600, 0],
            [0, 37_200, 0],
          ],
        },
      ],
    };
    const tt = dayTimetable(three, "2026-11-29", pts)!;
    const rec = (id: string, t: number): LiveDay["trips"][number] => ({
      id,
      op: "SC",
      route: "Orange Line",
      stops: [
        ["a", MIDNIGHT + t],
        ["c", MIDNIGHT + t + 240],
      ],
    });
    const both = applyLive(tt, day([rec("SC:1", 36_000), rec("SC:3", 37_200)]));
    expect([both.matched, both.dropped]).toEqual([2, 1]);
    expect(earliestArrivals(both.tt, pts[0], 36_300).arr[2]).toBe(37_440);
    // only the 10:00 caught: the recorder may have stopped, so 10:10 and 10:20 stay
    const one = applyLive(tt, day([rec("SC:1", 36_000)]));
    expect([one.matched, one.dropped]).toEqual([1, 0]);
    expect(earliestArrivals(one.tt, pts[0], 36_300).arr[2]).toBe(36_840);
  });

  it("reads the cancelled flag from train times and raw polls, for 511 only", async () => {
    const times = {
      feeds: {
        "511": [["SC:2", "SC:Orange Line", "10:10:00", [], 1]],
        bart: [["9", "", "", [["M90-2", 5]], 1]],
      },
    };
    const trips = await fetchLiveTrips(
      "https://rec.example",
      "bayarea",
      "2026-11-29",
      0,
      1,
      "pw",
      (async () =>
        new Response(JSON.stringify(times))) as unknown as typeof fetch,
    );
    expect(trips).toEqual([
      { id: "9", op: "BART", route: "", stops: [["M90-2", 5]] },
      {
        id: "SC:2",
        op: "SC",
        route: "Orange Line",
        stops: [],
        start: "10:10:00",
        cancelled: true,
      },
    ]);
    const raw = observedTrips([
      {
        feed: "511",
        rows: [
          {
            trips: [
              {
                id: "SC:2",
                route: "SC:Orange Line",
                start: "10:10:00",
                rel: 3,
                stops: [],
              },
            ],
          },
        ],
      },
    ]);
    expect(raw).toEqual([
      {
        id: "SC:2",
        op: "SC",
        route: "Orange Line",
        stops: [],
        start: "10:10:00",
        cancelled: true,
      },
    ]);
  });

  it("falls back to raw polls in two-hour pieces per feed when the day has no train times", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      if (url.endsWith("/times"))
        return new Response('{"error":"not found"}', { status: 404 });
      return new Response(JSON.stringify({ rows: [] }));
    }) as unknown as typeof fetch;
    await fetchLiveTrips(
      "https://rec.example/",
      "bayarea",
      "2026-11-29",
      0,
      3 * 3600_000,
      "pw",
      fetchFn,
    );
    expect(urls).toEqual([
      "https://rec.example/bayarea/2026-11-29/times",
      "https://rec.example/bayarea/2026-11-29/bart?from=0&to=7200000",
      "https://rec.example/bayarea/2026-11-29/bart?from=7200000&to=10800000",
      "https://rec.example/bayarea/2026-11-29/511?from=0&to=7200000",
      "https://rec.example/bayarea/2026-11-29/511?from=7200000&to=10800000",
    ]);
  });

  it("reads the day’s train times when the recorder has them, without Muni buses", async () => {
    const urls: string[] = [];
    const feeds = {
      bart: [["77", "", "", [["M90-2", 6]]]],
      "511": [
        [
          "SC:1",
          "SC:Orange Line",
          "14:00:00",
          [
            ["a", 100],
            ["b", 240],
          ],
        ],
        ["SF:2", "SF:N", "14:00:00", [["x", 50]]],
        ["SF:3", "SF:14", "14:00:00", [["y", 60]]],
      ],
    };
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ feeds }));
    }) as unknown as typeof fetch;
    const trips = await fetchLiveTrips(
      "https://rec.example",
      "bayarea",
      "2026-11-29",
      0,
      3 * 3600_000,
      "pw",
      fetchFn,
    );
    expect(urls).toEqual(["https://rec.example/bayarea/2026-11-29/times"]);
    expect(trips).toEqual([
      { id: "77", op: "BART", route: "", stops: [["M90-2", 6]] },
      {
        id: "SC:1",
        op: "SC",
        route: "Orange Line",
        stops: [
          ["a", 100],
          ["b", 240],
        ],
      },
      { id: "SF:2", op: "SF", route: "N", stops: [["x", 50]] },
    ]);
  });
});
