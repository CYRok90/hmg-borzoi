import { describe, expect, it } from "vitest";
import { groupTimeseriesMetrics } from "./timeseries-groups";

describe("groupTimeseriesMetrics", () => {
  it("puts metrics that share one log scan together and leaves the others on their own", () => {
    expect(groupTimeseriesMetrics([
      "memory", "httpConnections", "successQueries", "cpu", "partsCount", "queryType", "connectionErrors",
    ])).toEqual([
      ["memory"],
      ["httpConnections", "partsCount"],
      ["successQueries", "queryType"],
      ["cpu"],
      ["connectionErrors"],
    ]);
  });

  it("ignores unsupported metrics", () => {
    expect(groupTimeseriesMetrics(["unknown", "cpu"])).toEqual([["cpu"]]);
  });
});
