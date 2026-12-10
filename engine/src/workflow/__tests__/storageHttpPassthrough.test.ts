import { describe, expect, it } from "bun:test";
import { applyStorageHttpPassthrough } from "../storageHttpPassthrough";

describe("applyStorageHttpPassthrough", () => {
  it("fills upload protocol fields from HTTP body when step params are undefined", () => {
    const result = applyStorageHttpPassthrough(
      {
        operation: "upload",
        bucket: "patient-files",
        file_path: "report.pdf",
      },
      {
        content_type: "application/pdf",
        size_bytes: 12345,
        confirm: false,
        client_upload: true,
      },
    );

    expect(result).toEqual({
      operation: "upload",
      bucket: "patient-files",
      file_path: "report.pdf",
      content_type: "application/pdf",
      size_bytes: 12345,
      confirm: false,
      client_upload: true,
    });
  });

  it("does not override values already resolved on the step", () => {
    const result = applyStorageHttpPassthrough(
      {
        operation: "upload",
        bucket: "patient-files",
        content_type: "image/png",
        size_bytes: 99,
      },
      {
        content_type: "application/pdf",
        size_bytes: 12345,
      },
    );

    expect(result.content_type).toBe("image/png");
    expect(result.size_bytes).toBe(99);
  });

  it("does not inject when operation is missing (no inference)", () => {
    const result = applyStorageHttpPassthrough(
      { bucket: "patient-files", file_path: "a.pdf" },
      { content_type: "application/pdf", size_bytes: 1, confirm: true },
    );

    expect(result).toEqual({ bucket: "patient-files", file_path: "a.pdf" });
  });

  it("fills confirm-phase fields for upload", () => {
    const result = applyStorageHttpPassthrough(
      {
        operation: "upload",
        bucket: "patient-files",
        file_path: "report.pdf",
      },
      {
        confirm: true,
        storage_path: "user/report.pdf",
        filename: "report.pdf",
        content_type: "application/pdf",
        size_bytes: 12345,
        client_upload: true,
      },
    );

    expect(result.confirm).toBe(true);
    expect(result.storage_path).toBe("user/report.pdf");
    expect(result.filename).toBe("report.pdf");
  });

  it("fills download helpers from HTTP body", () => {
    const result = applyStorageHttpPassthrough(
      {
        operation: "download",
        bucket: "patient-files",
        file_path: "user/report.pdf",
      },
      { expires_minutes: 30, download: true },
    );

    expect(result.expires_minutes).toBe(30);
    expect(result.download).toBe(true);
  });

  it("passes path and url upload aliases from HTTP body", () => {
    const result = applyStorageHttpPassthrough(
      { operation: "upload", bucket: "docs" },
      { path: "folder/report.pdf", url: "ignored-if-path-set", filename: "report.pdf" },
    );
    expect(result.path).toBe("folder/report.pdf");
    expect(result.filename).toBe("report.pdf");
  });

  it("passes list pagination fields from HTTP body", () => {
    const result = applyStorageHttpPassthrough(
      { operation: "list", bucket: "docs" },
      { prefix: "invoices/", page: 2, per_page: 50 },
    );
    expect(result).toMatchObject({ prefix: "invoices/", page: 2, per_page: 50 });
  });

  it("ignores non-object HTTP bodies", () => {
    expect(
      applyStorageHttpPassthrough({ operation: "upload" }, null),
    ).toEqual({ operation: "upload" });
  });
});
