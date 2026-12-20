import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ActiveMergesPanel } from "./operations/ActiveMergesPanel";
import { DDLQueuePanel } from "./operations/DDLQueuePanel";
import { DistributionQueuePanel } from "./operations/DistributionQueuePanel";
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

  it("sorts active merges by raw bytes even when the displayed sizes are identical", () => {
    const merge = { database: "db", elapsed_sec: 1, progress_pct: 50, num_parts: 2, is_mutation: 0, rows_per_sec: 1 };
    const tib = 1024 ** 4;
    render(
      <ActiveMergesPanel
        data={[
          { ...merge, table: "smaller", memory: "1.00 TiB", memory_raw: String(tib), bytes_read: "2.00 TiB", bytes_read_raw: String(2 * tib) },
          { ...merge, table: "larger", memory: "1.00 TiB", memory_raw: String(tib + 5 * 1024 ** 3), bytes_read: "2.00 TiB", bytes_read_raw: String(2 * tib + 5 * 1024 ** 3) },
        ]}
        selectedNodes={[]}
        loading={false}
      />,
    );

    for (const label of ["Memory", "Read"]) {
      const header = screen.getByText(label);
      fireEvent.click(header);
      expect(screen.getAllByRole("row")[1]).toHaveTextContent("smaller");
      fireEvent.click(header);
      expect(screen.getAllByRole("row")[1]).toHaveTextContent("larger");
      fireEvent.click(header); // clear sorting before the next column
    }
  });

  it("sorts distribution queue bytes by raw bytes even when the displayed sizes are identical", () => {
    const tib = 1024 ** 4;
    const item = { database: "db", pending_files: 1, broken_files: 0, bytes: "1.00 TiB", oldest_age: "1 second" };
    render(
      <DistributionQueuePanel
        data={[
          { ...item, table: "smaller", bytes_raw: String(tib) },
          { ...item, table: "larger", bytes_raw: String(tib + 5 * 1024 ** 3) },
        ]}
        selectedNodes={[]}
        loading={false}
      />,
    );

    const header = screen.getByText("Bytes");
    fireEvent.click(header);
    expect(screen.getAllByRole("row")[1]).toHaveTextContent("smaller");
    fireEvent.click(header);
    expect(screen.getAllByRole("row")[1]).toHaveTextContent("larger");
  });
});
