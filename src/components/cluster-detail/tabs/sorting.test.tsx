import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DDLQueuePanel } from "./operations/DDLQueuePanel";
import { FailedQueriesTable } from "./queries/FailedQueriesTable";

// Render every row in jsdom while keeping the real DataTable sorting behavior.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: 0, end: 0 })),
    getTotalSize: () => 0,
    measureElement: () => {},
  }),
}));

describe("cluster table sort keys", () => {
  it("sorts failed queries by bytes even when the displayed sizes are identical", () => {
    const query = {
      event_time: "2026-01-01 12:00:00",
      hostname: "node1",
      query: "SELECT 1",
      exception: "error",
      query_duration_ms: 5,
      readable_memory_usage: "1.00 GiB",
    };
    render(
      <FailedQueriesTable
        failedQueries={[
          { ...query, query_id: "1", user: "smaller", memory_usage: String(1024 ** 3) },
          { ...query, query_id: "2", user: "larger", memory_usage: String(1024 ** 3 + 5 * 1024 ** 2) },
        ]}
        loadingFailed={false}
        timezone="UTC"
        timeRangeLabel="1h"
      />,
    );

    expect(screen.getAllByText("1.00 GiB")).toHaveLength(2);
    const header = screen.getByText("Memory");
    fireEvent.click(header);
    expect(screen.getAllByRole("row")[1]).toHaveTextContent("smaller");
    fireEvent.click(header);
    expect(screen.getAllByRole("row")[1]).toHaveTextContent("larger");
  });

  it("sorts DDL queue ages by numeric seconds even without a display label", () => {
    render(
      <DDLQueuePanel
        data={[
          { query: "older", age_seconds: "1000", age: "16 minutes and 40 seconds" },
          { query: "newer", age_seconds: "999" },
        ]}
        loading={false}
        selectedNodes={[]}
        timezone="UTC"
      />,
    );

    const header = screen.getByText("Age");
    fireEvent.click(header);
    expect(screen.getAllByRole("row")[1]).toHaveTextContent("newer");
    fireEvent.click(header);
    expect(screen.getAllByRole("row")[1]).toHaveTextContent("older");
  });
});
