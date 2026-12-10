import { getSettings } from "./config";
import { createServiceRoleToken } from "./security";
import { isPoolMode } from "./project-config";
import * as r2 from "./storage-r2";
import { currentProjectId } from "./current-project";

const settings = getSettings();

export type StorageScope = "project" | "user";

export class BucketNotFoundError extends Error {
  bucket: string;
  constructor(bucket: string, message?: string) {
    super(message || `Bucket '${bucket}' no encontrado`);
    this.name = "BucketNotFoundError";
    this.bucket = bucket;
  }
}

export class StorageClient {
  private baseUrl: string;
  private authToken?: string;
  private userId?: string;

  constructor(
    authToken?: string,
    identity?: Record<string, any> | null,
    scope: StorageScope = "project",
  ) {
    this.baseUrl = settings.STORAGE_API_URL.replace(/\/$/, "");
    this.authToken = authToken;
    // Private storage is project-scoped by default. Authenticated users of the
    // same app often need to share invoices, delivery notes, product images,
    // and attachments. Per-user namespacing must therefore be explicit rather
    // than inferred merely from the presence of a user JWT.
    if (scope !== "user") return;
    const id = identity?.id ?? identity?.sub;
    const role = String(identity?.role || "").toLowerCase();
    const reservedIds = new Set([
      "anonymous",
      "project_api_key",
      "service_role",
      "webhook",
      "schedule",
      "system",
      "00000000-0000-0000-0000-000000000000",
    ]);
    if (id && role !== "service_role" && !reservedIds.has(String(id))) {
      this.userId = String(id);
    }
  }

  private get userPrefix(): string | undefined {
    return this.userId ? `users/${encodeURIComponent(this.userId)}` : undefined;
  }

  private scopePrefix(prefix?: string): string | undefined {
    const root = this.userPrefix;
    if (!root) return prefix;
    const clean = String(prefix || "").replace(/^\/+|\/+$/g, "");
    if (!clean || clean === root) return `${root}/`;
    if (clean.startsWith(`${root}/`)) return clean;
    if (clean.startsWith("users/")) throw new Error("Access denied: storage path belongs to another user.");
    return `${root}/${clean}`;
  }

  private scopeName(name: string): string {
    const root = this.userPrefix;
    if (!root) return name;
    const clean = String(name || "").replace(/^\/+/, "");
    if (clean === root || clean.startsWith(`${root}/`)) return clean;
    if (clean.startsWith("users/")) throw new Error("Access denied: storage object belongs to another user.");
    return `${root}/${clean}`;
  }

  private assertPhysicalPathScope(bucket: string, filePath: string): void {
    const root = this.userPrefix;
    if (!root) return;
    const expected = `${currentProjectId()}/${bucket}/${root}/`;
    if (!String(filePath || "").startsWith(expected)) {
      throw new Error("Access denied: upload path belongs to another user.");
    }
  }

  private async getHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    const { currentStorageServiceRoleKey } = require("./current-project");
    const token = this.authToken || currentStorageServiceRoleKey() || createServiceRoleToken();
    headers["Authorization"] = `Bearer ${token}`;
    return headers;
  }

  private async handleResponse<T = any>(response: Response): Promise<T> {
    if (response.status === 404) {
      try {
        const errorDetail = await response.clone().json() as any;
        if (errorDetail?.error === "BUCKET_NOT_FOUND") {
          throw new BucketNotFoundError(
            errorDetail.bucket || "unknown",
            errorDetail.message
          );
        }
      } catch (e) {
        if (e instanceof BucketNotFoundError) throw e;
      }
    }

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Storage API error (${response.status}): ${text}`);
    }

    return response.json() as Promise<T>;
  }

  async signUpload(
    bucket: string,
    filename: string,
    contentType: string,
    sizeBytes: number,
    prefix?: string
  ) {
    const scopedPrefix = this.scopePrefix(prefix);
    if (isPoolMode()) {
      return r2.signUpload({ bucket, filename, contentType, sizeBytes, prefix: scopedPrefix });
    }
    const response = await fetch(`${this.baseUrl}/storage/v1/object/sign-upload`, {
      method: "POST",
      headers: await this.getHeaders(),
      body: JSON.stringify({ bucket, filename, content_type: contentType, size_bytes: sizeBytes, prefix: scopedPrefix }),
    });
    return this.handleResponse(response);
  }

  async verifyUpload(
    bucket: string,
    filePath: string,
    filename: string,
    contentType: string,
    sizeBytes: number,
    prefix?: string
  ) {
    this.assertPhysicalPathScope(bucket, filePath);
    const scopedPrefix = this.scopePrefix(prefix);
    if (isPoolMode()) {
      return r2.verifyUpload({ bucket, filePath, originalFilename: filename, contentType, sizeBytes, prefix: scopedPrefix });
    }
    const response = await fetch(`${this.baseUrl}/storage/v1/object/verify-upload`, {
      method: "POST",
      headers: await this.getHeaders(),
      body: JSON.stringify({ bucket, file_path: filePath, original_filename: filename, content_type: contentType, size_bytes: sizeBytes, prefix: scopedPrefix }),
    });
    return this.handleResponse(response);
  }

  async listObjects(
    bucket: string,
    prefix?: string,
    limit: number = 20,
    offset: number = 0
  ) {
    const scopedPrefix = this.scopePrefix(prefix);
    if (isPoolMode()) {
      return r2.listObjects({ bucket, prefix: scopedPrefix, limit, offset });
    }
    const url = new URL(`${this.baseUrl}/storage/v1/object/list`);
    url.searchParams.append("bucket", bucket);
    url.searchParams.append("limit", limit.toString());
    url.searchParams.append("offset", offset.toString());
    if (scopedPrefix) url.searchParams.append("prefix", scopedPrefix);
    const response = await fetch(url.toString(), { method: "GET", headers: await this.getHeaders() });
    return this.handleResponse(response);
  }

  async listFolders(
    bucket: string,
    prefix?: string,
    limit: number = 100,
    offset: number = 0
  ) {
    const scopedPrefix = this.scopePrefix(prefix);
    if (isPoolMode()) {
      return r2.listFolders({ bucket, prefix: scopedPrefix, limit, offset });
    }
    const url = new URL(`${this.baseUrl}/storage/v1/object/list-folders`);
    url.searchParams.append("bucket", bucket);
    url.searchParams.append("limit", limit.toString());
    url.searchParams.append("offset", offset.toString());
    if (scopedPrefix) url.searchParams.append("prefix", scopedPrefix);
    const response = await fetch(url.toString(), { method: "GET", headers: await this.getHeaders() });
    return this.handleResponse(response);
  }

  async listObjectsV2(payload: {
    bucket: string;
    path?: string;
    limit?: number;
    offset?: number;
    search?: string;
  }) {
    const scopedPath = this.scopePrefix(payload.path);
    if (isPoolMode()) {
      return r2.listObjects({ bucket: payload.bucket, prefix: scopedPath, limit: payload.limit, offset: payload.offset });
    }
    const response = await fetch(`${this.baseUrl}/storage/v1/object/list-v2`, {
      method: "POST",
      headers: await this.getHeaders(),
      body: JSON.stringify({ ...payload, path: scopedPath }),
    });
    return this.handleResponse(response);
  }

  async listBuckets() {
    if (isPoolMode()) return r2.listBuckets();
    const response = await fetch(`${this.baseUrl}/storage/v1/bucket`, { method: "GET", headers: await this.getHeaders() });
    return this.handleResponse(response);
  }

  async getBucket(id: string) {
    if (isPoolMode()) return r2.getBucket(id);
    const response = await fetch(`${this.baseUrl}/storage/v1/bucket/${id}`, { method: "GET", headers: await this.getHeaders() });
    return this.handleResponse(response);
  }

  async deleteBucket(id: string) {
    if (isPoolMode()) return r2.deleteBucket(id);
    const response = await fetch(`${this.baseUrl}/storage/v1/bucket/${id}`, { method: "DELETE", headers: await this.getHeaders() });
    return this.handleResponse(response);
  }

  async getObjectInfo(bucket: string, name: string) {
    if (isPoolMode()) {
      const isObjectId = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(String(name));
      const scopedName = isObjectId && this.userPrefix ? name : this.scopeName(name);
      return r2.getObjectInfo({ bucket, name: scopedName, requiredPrefix: this.userPrefix });
    }
    const scopedName = this.scopeName(name);
    const url = new URL(`${this.baseUrl}/storage/v1/object/info`);
    url.searchParams.append("bucket", bucket);
    url.searchParams.append("name", scopedName);
    const response = await fetch(url.toString(), { method: "GET", headers: await this.getHeaders() });
    return this.handleResponse(response);
  }

  async deleteObject(bucket: string, name: string) {
    const scopedName = this.scopeName(name);
    if (isPoolMode()) {
      return r2.deleteObject({ bucket, name: scopedName });
    }
    const url = new URL(`${this.baseUrl}/storage/v1/object`);
    url.searchParams.append("bucket", bucket);
    url.searchParams.append("name", scopedName);
    const response = await fetch(url.toString(), { method: "DELETE", headers: await this.getHeaders() });
    return this.handleResponse(response);
  }

  async signDownload(
    bucket: string,
    name: string,
    expiresMinutes: number = 15,
    download: boolean = true
  ) {
    const scopedName = this.scopeName(name);
    if (isPoolMode()) {
      return r2.signDownload({ bucket, name: scopedName, expiresMinutes, download });
    }
    const response = await fetch(`${this.baseUrl}/storage/v1/object/sign-download`, {
      method: "POST",
      headers: await this.getHeaders(),
      body: JSON.stringify({ bucket, name: scopedName, expires_minutes: expiresMinutes, download }),
    });
    return this.handleResponse(response);
  }

  async getQuota(): Promise<{
    used_bytes: number;
    limit_bytes: number;
    available_bytes: number;
    usage_percent: number;
  }> {
    if (isPoolMode()) {
      return r2.getQuota();
    }
    const response = await fetch(`${this.baseUrl}/storage/v1/quota`, {
      method: "GET",
      headers: await this.getHeaders(),
    });
    return this.handleResponse(response);
  }

  async uploadFile(
    bucket: string,
    filename: string,
    content: Buffer | string | Uint8Array,
    contentType: string,
    prefix?: string
  ) {
    const sizeBytes = content instanceof Uint8Array ? content.byteLength : Buffer.byteLength(content as any);

    // PASO 1: Obtener URL firmada
    const signData = await this.signUpload(
      bucket,
      filename,
      contentType,
      sizeBytes,
      prefix
    ) as any;

    const { upload_url, file_path, headers = {}, method = "PUT" } = signData;

    // PASO 2: Subir archivo directamente al storage provider
    const uploadHeaders: Record<string, string> = {
      "Content-Type": contentType,
      ...headers,
    };

    const uploadResponse = await fetch(upload_url, {
      method,
      headers: uploadHeaders,
      body: content,
    });

    if (!uploadResponse.ok) {
      const text = await uploadResponse.text();
      throw new Error(`Upload to storage provider failed (${uploadResponse.status}): ${text}`);
    }

    // PASO 3: Verificar y registrar en DB
    return await this.verifyUpload(
      bucket,
      file_path,
      filename,
      contentType,
      sizeBytes,
      prefix
    );
  }
}
