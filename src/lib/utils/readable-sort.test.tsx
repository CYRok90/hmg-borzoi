import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "@/components/ui/data-table";
import {
  parseReadableDuration,
  parseReadableSize,
  readableDurationSortingFn,
  readableSizeSortingFn,
} from "./readable-sort";

vi.mock("@/components/ui/pagination-bar", () => ({
  PaginationBar: () => <div data-testid="pagination-bar" />,
}));

describe("parseReadableSize", () => {
  it("converts ClickHouse formatReadableSize output to bytes", () => {
    expect(parseReadableSize("1.00 B")).toBe(1);
    expect(parseReadableSize("512.00 KiB")).toBe(512 * 1024);
    expect(parseReadableSize("1000.00 MiB")).toBe(1000 * 1024 ** 2);
    expect(parseReadableSize("4.00 GiB")).toBe(4 * 1024 ** 3);
    expect(parseReadableSize("1.50 TiB")).toBe(1.5 * 1024 ** 4);
  });

  it("returns null for empty or unparsable values", () => {
    expect(parseReadableSize(undefined)).toBeNull();
    expect(parseReadableSize(null)).toBeNull();
    expect(parseReadableSize("")).toBeNull();
    expect(parseReadableSize("—")).toBeNull();
    expect(parseReadableSize("12 parsecs")).toBeNull();
  });
});

describe("parseReadableDuration", () => {
  it("converts ClickHouse formatReadableTimeDelta output to seconds", () => {
    expect(parseReadableDuration("5 seconds")).toBe(5);
    expect(parseReadableDuration("1 minute and 5 seconds")).toBe(65);
    expect(parseReadableDuration("2 hours, 3 minutes and 4 seconds")).toBe(7384);
    expect(parseReadableDuration("1 day, 2 hours, 3 minutes and 4 seconds")).toBe(93784);
  });

  it("matches the 30.5-day month boundary in ClickHouse", () => {
    expect(parseReadableDuration("30 days, 11 hours, 59 minutes and 59 seconds")).toBe(2_635_199);
    expect(parseReadableDuration("1 month")).toBe(2_635_200);
  });

  it("applies a leading minus sign to the entire duration", () => {
    expect(parseReadableDuration("-5 seconds")).toBe(-5);
    expect(parseReadableDuration("-1 minute and 5 seconds")).toBe(-65);
  });

  it("returns null when there is no duration", () => {
    expect(parseReadableDuration("never attempted")).toBeNull();
    expect(parseReadableDuration(undefined)).toBeNull();
    expect(parseReadableDuration("")).toBeNull();
  });
});

interface SizeRow {
  name: string;
  memory?: string;
}

interface AgeRow {
  name: string;
  age?: string;
}

function renderedOrder(): string[] {
  return screen
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.textContent ?? "");
}

describe("DataTable with readable sorting functions", () => {
  const sizeColumns: ColumnDef<SizeRow>[] = [
    { accessorKey: "name", header: "Name" },
    { accessorKey: "memory", header: "Memory", sortingFn: readableSizeSortingFn<SizeRow>() },
  ];

  const sizeData: SizeRow[] = [
    { name: "a", memory: "1000.00 MiB" },
    { name: "b", memory: "4.00 GiB" },
    { name: "c", memory: "512.00 KiB" },
    { name: "d", memory: "10.00 GiB" },
  ];

  it("sorts memory by actual size, not by the leading number (descending)", () => {
    render(<DataTable columns={sizeColumns} data={sizeData} disableVirtualization />);

    const header = screen.getByText("Memory");
    fireEvent.click(header); // asc
    fireEvent.click(header); // desc

    const order = renderedOrder();
    expect(order.map((text) => text[0])).toEqual(["d", "b", "a", "c"]);
  });

  it("sorts memory ascending by actual size", () => {
    render(<DataTable columns={sizeColumns} data={sizeData} disableVirtualization />);

    fireEvent.click(screen.getByText("Memory"));

    expect(renderedOrder().map((text) => text[0])).toEqual(["c", "a", "b", "d"]);
  });

  it("sorts durations by elapsed time instead of the leading number", () => {
    const ageColumns: ColumnDef<AgeRow>[] = [
      { accessorKey: "name", header: "Name" },
      { accessorKey: "age", header: "Age", sortingFn: readableDurationSortingFn<AgeRow>() },
    ];
    const ageData: AgeRow[] = [
      { name: "a", age: "30 seconds" },
      { name: "b", age: "2 minutes and 5 seconds" },
      { name: "c", age: "1 hour, 1 minute and 1 second" },
      { name: "d", age: "never attempted" },
      { name: "e", age: "-5 seconds" },
      { name: "f", age: "2 seconds" },
    ];

    render(<DataTable columns={ageColumns} data={ageData} disableVirtualization />);

    const header = screen.getByText("Age");
    fireEvent.click(header); // asc
    fireEvent.click(header); // desc

    expect(renderedOrder().map((text) => text[0])).toEqual(["c", "b", "a", "f", "e", "d"]);
  });
});
