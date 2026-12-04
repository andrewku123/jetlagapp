import { describe, expect, it } from "vitest";
import type { PackedTrip } from "../src/feeds";
import { mergeTrips, timedTrips, type DayTimes } from "../src/times";

const trip = (
  id: string,
  start: string,
  stops: (string | number | null)[][],
): PackedTrip => [id, "SF:14", "20261129", start, 0, stops];

describe("train times", () => {
  it("keeps each stop’s last prediction, also after the stop leaves the feed", () => {
    const day: DayTimes = new Map();
    mergeTrips(day, [
      trip("SF:1", "14:05:00", [
        ["a", 100, 110, 0],
        ["b", 200, null, 0],
      ]),
    ]);
    mergeTrips(day, [trip("SF:1", "14:05:00", [["b", 230, 240, 30]])]);
    expect(timedTrips(day)).toEqual([
      [
        "SF:1",
        "SF:14",
        "14:05:00",
        [
          ["a", 110],
          ["b", 240],
        ],
      ],
    ]);
  });

  it("drops stops the train skipped", () => {
    const day: DayTimes = new Map();
    mergeTrips(day, [
      trip("SF:1", "14:05:00", [
        ["a", 100, 110, 0],
        ["b", 200, 210, 0],
      ]),
    ]);
    mergeTrips(day, [trip("SF:1", "14:05:00", [["b", null, null, null, 1]])]);
    expect(timedTrips(day)[0][3]).toEqual([["a", 110]]);
  });

  it("keeps 511 trips flagged cancelled until un-flagged, and ignores BART flags", () => {
    const day: DayTimes = new Map();
    const cancelled: PackedTrip = [
      "SC:2",
      "SC:Blue Line",
      "20261129",
      "16:02:00",
      3,
      [],
    ];
    expect([...mergeTrips(day, [cancelled])]).toEqual(["16"]);
    expect(timedTrips(day)).toEqual([
      ["SC:2", "SC:Blue Line", "16:02:00", [], 1],
    ]);
    mergeTrips(day, [
      ["SC:2", "SC:Blue Line", "20261129", "16:02:00", 0, [["a", 100, 110, 0]]],
    ]);
    expect(timedTrips(day)).toEqual([
      ["SC:2", "SC:Blue Line", "16:02:00", [["a", 110]]],
    ]);
    mergeTrips(day, [["77", "", "", "", 3, [["M90-2", 7200, 7260, 0]]]]);
    expect(timedTrips(day).find((t) => t[0] === "77")).toEqual([
      "77",
      "",
      "",
      [["M90-2", 7260]],
    ]);
  });

  it("marks only the parts that changed, by start hour or first time for BART", () => {
    const day: DayTimes = new Map();
    expect([
      ...mergeTrips(day, [trip("SF:1", "14:05:00", [["a", 100, 110, 0]])]),
    ]).toEqual(["14"]);
    expect(
      mergeTrips(day, [trip("SF:1", "14:05:00", [["a", 100, 110, 0]])]).size,
    ).toBe(0);
    const bart: PackedTrip = ["123", "", "", "", 0, [["M90-2", 7200, 7260, 0]]];
    expect([...mergeTrips(day, [bart])]).toEqual(["u2"]);
    expect(timedTrips(day, "u2")).toHaveLength(1);
  });
});
