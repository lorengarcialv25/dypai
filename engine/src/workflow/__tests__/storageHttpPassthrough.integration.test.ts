import { afterEach, describe, expect, it, mock } from "bun:test";
import { WorkflowContext } from "../context";
import { stepExecutor } from "../stepExecutor";
import { clearNodeCache } from "../nodes/registry";

const signUploadMock = mock(() =>
  Promise.resolve({
    upload_url: "https://r2.example/upload?sig=abc",
    method: "PUT",
    headers: { "x-amz-acl": "private" },
    file_path: "patient-files/report.pdf",
    expires_in: 900,
  }),
);

mock.module("../../core/storage", () => ({
  StorageClient: class {
    signUpload = signUploadMock;
  },
}));

describe("storage HTTP passthrough integration", () => {
  afterEach(() => {
    clearNodeCache();
    signUploadMock.mockClear();
  });

  it("merges SDK upload body into legacy flow step before dypai_storage runs", async () => {
    const httpBody = {
      operation: "upload",
      file_path: "report.pdf",
      content_type: "application/pdf",
      size_bytes: 4096,
      confirm: false,
      client_upload: true,
    };

    const context = new WorkflowContext(
      httpBody,
      { id: "user_text_id", role: "authenticated" },
      { debug: true },
    );

    const result = await stepExecutor.executeStep(
      {
        id: "storage",
        node_type: "dypai_storage",
        parameters: {
          operation: "${input.operation}",
          bucket: "patient-files",
          file_path: "${input.file_path}",
        },
      },
      context,
    );

    expect(signUploadMock).toHaveBeenCalledTimes(1);
    expect(context.nodesInputs.storage).toMatchObject({
      operation: "upload",
      bucket: "patient-files",
      file_path: "report.pdf",
      content_type: "application/pdf",
      size_bytes: 4096,
      confirm: false,
      client_upload: true,
    });
    expect(result.response?.upload_url).toBe("https://r2.example/upload?sig=abc");
    expect(result.response?.storage_path).toBe("patient-files/report.pdf");
  });
});
