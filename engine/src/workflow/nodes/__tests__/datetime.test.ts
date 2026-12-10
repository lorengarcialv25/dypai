import { describe, it, expect } from "bun:test";
import { DateTimeNode } from "../datetime";
import { mockContext } from "./helpers";

describe("DateTime Node", () => {
  describe("now operation", () => {
    it("returns current time in multiple formats", async () => {
      const ctx = mockContext({ operation: "now", format_pattern: "iso", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.iso).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(result.unix).toBeGreaterThan(0);
      expect(result.unix_ms).toBeGreaterThan(0);
    });
  });

  describe("format operation", () => {
    it("formats to date only", async () => {
      const ctx = mockContext({ operation: "format", date: "2026-06-15T10:30:00Z", format_pattern: "date", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.formatted).toBe("2026-06-15");
    });

    it("formats to time only", async () => {
      const ctx = mockContext({ operation: "format", date: "2026-06-15T10:30:45Z", format_pattern: "time", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.formatted).toBe("10:30:45.000");
    });

    it("formats to unix timestamp", async () => {
      const ctx = mockContext({ operation: "format", date: "2026-06-15T00:00:00Z", format_pattern: "unix", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(Number(result.formatted)).toBeGreaterThan(0);
    });

    it("formats with custom pattern", async () => {
      const ctx = mockContext({ operation: "format", date: "2026-06-15T10:30:00Z", format_pattern: "custom", custom_format: "YYYY/MM/DD HH:mm", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.formatted).toBe("2026/06/15 10:30");
    });
  });

  describe("parse operation", () => {
    it("parses ISO string", async () => {
      const ctx = mockContext({ operation: "parse", date: "2026-01-15T10:30:00Z", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.valid).toBe(true);
      expect(result.iso).toBe("2026-01-15T10:30:00.000Z");
    });

    it("parses unix timestamp (seconds)", async () => {
      const ctx = mockContext({ operation: "parse", date: "1750000000", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.valid).toBe(true);
    });

    it("throws on invalid date", async () => {
      const ctx = mockContext({ operation: "parse", date: "not-a-date", timezone: "UTC" });
      expect(DateTimeNode.run(ctx)).rejects.toThrow("Cannot parse date");
    });
  });

  describe("add operation", () => {
    it("adds days", async () => {
      const ctx = mockContext({ operation: "add", date: "2026-01-15T00:00:00Z", add_value: 10, add_unit: "days", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.iso).toBe("2026-01-25T00:00:00.000Z");
    });

    it("subtracts hours", async () => {
      const ctx = mockContext({ operation: "add", date: "2026-01-15T12:00:00Z", add_value: -3, add_unit: "hours", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.iso).toBe("2026-01-15T09:00:00.000Z");
    });

    it("adds months", async () => {
      const ctx = mockContext({ operation: "add", date: "2026-01-31T00:00:00Z", add_value: 1, add_unit: "months", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      // Jan 31 + 1 month = Feb 28 (2026 is not a leap year)
      expect(result.iso).toMatch(/^2026-02-28/);
    });
  });

  describe("difference operation", () => {
    it("calculates difference in days", async () => {
      const ctx = mockContext({
        operation: "difference",
        date: "2026-01-01T00:00:00Z",
        date_b: "2026-01-11T00:00:00Z",
        diff_unit: "days", timezone: "UTC",
      });
      const result = await DateTimeNode.run(ctx);
      expect(result.difference).toBe(10);
    });

    it("calculates difference in hours", async () => {
      const ctx = mockContext({
        operation: "difference",
        date: "2026-01-01T00:00:00Z",
        date_b: "2026-01-01T06:00:00Z",
        diff_unit: "hours", timezone: "UTC",
      });
      const result = await DateTimeNode.run(ctx);
      expect(result.difference).toBe(6);
    });
  });

  describe("compare operation", () => {
    it("detects before", async () => {
      const ctx = mockContext({ operation: "compare", date: "2026-01-01", date_b: "2026-06-01", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.is_before).toBe(true);
      expect(result.is_after).toBe(false);
    });

    it("detects after", async () => {
      const ctx = mockContext({ operation: "compare", date: "2026-12-01", date_b: "2026-01-01", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.is_after).toBe(true);
    });
  });

  describe("extract operation", () => {
    it("extracts date parts", async () => {
      const ctx = mockContext({ operation: "extract", date: "2026-06-15T10:30:45Z", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.year).toBe(2026);
      expect(result.month).toBe(6);
      expect(result.day).toBe(15);
      expect(result.hour).toBe(10);
      expect(result.minute).toBe(30);
      expect(result.second).toBe(45);
      expect(result.is_weekend).toBe(false); // June 15, 2026 is Monday
    });
  });

  describe("boundary operation", () => {
    it("gets start of day", async () => {
      const ctx = mockContext({ operation: "boundary", date: "2026-06-15T10:30:45Z", boundary_type: "start_of_day", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.iso).toBe("2026-06-15T00:00:00.000Z");
    });

    it("gets end of day", async () => {
      const ctx = mockContext({ operation: "boundary", date: "2026-06-15T10:30:45Z", boundary_type: "end_of_day", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.iso).toBe("2026-06-15T23:59:59.999Z");
    });

    it("gets start of month", async () => {
      const ctx = mockContext({ operation: "boundary", date: "2026-06-15T10:30:45Z", boundary_type: "start_of_month", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.iso).toBe("2026-06-01T00:00:00.000Z");
    });

    it("gets end of month", async () => {
      const ctx = mockContext({ operation: "boundary", date: "2026-02-15T10:30:45Z", boundary_type: "end_of_month", timezone: "UTC" });
      const result = await DateTimeNode.run(ctx);
      expect(result.iso).toBe("2026-02-28T23:59:59.999Z");
    });
  });
});
