/**
 * Storage Router — Direct R2 presigned URLs.
 *
 * Replaces the Rust storage sidecar in pool mode.
 * In dedicated mode, continues proxying to the Rust service.
 *
 * All file transfers happen directly between the client and R2.
 * This router only handles URL signing and metadata management.
 */

import { Hono } from "hono";
import { requireServiceRole } from "../core/security";
import { isPoolMode } from "../core/project-config";
import * as r2 from "../core/storage-r2";

const storage = new Hono();

// Only handle storage in pool mode — dedicated mode uses the Rust sidecar via nginx
storage.use("*", async (c, next) => {
  if (!isPoolMode()) {
    return c.json({ error: "Storage routes not available in dedicated mode (use nginx proxy)" }, 404);
  }
  return next();
});

// Auth: all storage operations require service role
storage.use("*", async (c, next) => {
  try {
    requireServiceRole(c.req.header("Authorization"));
    return next();
  } catch (err: any) {
    return c.json({ error: err.message }, 401);
  }
});

// ─── Object Operations ──────────────────────────────────────────────────────

storage.post("/object/sign-upload", async (c) => {
  try {
    const body = await c.req.json();
    const result = await r2.signUpload({
      bucket: body.bucket,
      filename: body.filename,
      contentType: body.content_type,
      sizeBytes: body.size_bytes,
      prefix: body.prefix,
    });
    return c.json(result);
  } catch (err: any) {
    return c.json({ error: err.message }, err.statusCode || 500);
  }
});

storage.post("/object/verify-upload", async (c) => {
  try {
    const body = await c.req.json();
    const result = await r2.verifyUpload({
      bucket: body.bucket,
      filePath: body.file_path,
      originalFilename: body.original_filename,
      contentType: body.content_type,
      sizeBytes: body.size_bytes,
      prefix: body.prefix,
      ownerId: c.req.header("X-User-ID"),
    });
    return c.json(result);
  } catch (err: any) {
    return c.json({ error: err.message }, err.statusCode || 500);
  }
});

storage.post("/object/sign-download", async (c) => {
  try {
    const body = await c.req.json();
    const result = await r2.signDownload({
      bucket: body.bucket,
      name: body.name,
      expiresMinutes: body.expires_minutes,
      download: body.download,
    });
    return c.json(result);
  } catch (err: any) {
    return c.json({ error: err.message }, err.statusCode || 500);
  }
});

storage.get("/object/list", async (c) => {
  try {
    const result = await r2.listObjects({
      bucket: c.req.query("bucket") || "",
      prefix: c.req.query("prefix"),
      limit: parseInt(c.req.query("limit") || "20"),
      offset: parseInt(c.req.query("offset") || "0"),
    });
    return c.json(result);
  } catch (err: any) {
    return c.json({ error: err.message }, err.statusCode || 500);
  }
});

storage.get("/object/list-folders", async (c) => {
  try {
    const result = await r2.listFolders({
      bucket: c.req.query("bucket") || "",
      prefix: c.req.query("prefix"),
      limit: parseInt(c.req.query("limit") || "100"),
      offset: parseInt(c.req.query("offset") || "0"),
    });
    return c.json(result);
  } catch (err: any) {
    return c.json({ error: err.message }, err.statusCode || 500);
  }
});

storage.post("/object/list-v2", async (c) => {
  try {
    const body = await c.req.json();
    const result = await r2.listObjects({
      bucket: body.bucket,
      prefix: body.path,
      limit: body.limit,
      offset: body.offset,
    });
    return c.json(result);
  } catch (err: any) {
    return c.json({ error: err.message }, err.statusCode || 500);
  }
});

storage.get("/object/info", async (c) => {
  try {
    const result = await r2.getObjectInfo({
      bucket: c.req.query("bucket") || "",
      name: c.req.query("name") || "",
    });
    return c.json(result);
  } catch (err: any) {
    return c.json({ error: err.message }, err.statusCode || 500);
  }
});

storage.delete("/object", async (c) => {
  try {
    const result = await r2.deleteObject({
      bucket: c.req.query("bucket") || "",
      name: c.req.query("name") || "",
    });
    return c.json(result);
  } catch (err: any) {
    return c.json({ error: err.message }, err.statusCode || 500);
  }
});

// ─── Bucket Operations ──────────────────────────────────────────────────────

storage.get("/bucket", async (c) => {
  try {
    return c.json(await r2.listBuckets());
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

storage.get("/bucket/:id", async (c) => {
  try {
    return c.json(await r2.getBucket(c.req.param("id")));
  } catch (err: any) {
    return c.json({ error: err.message }, err.statusCode || 500);
  }
});

storage.delete("/bucket/:id", async (c) => {
  try {
    return c.json(await r2.deleteBucket(c.req.param("id")));
  } catch (err: any) {
    return c.json({ error: err.message }, err.statusCode || 500);
  }
});

// ─── Quota ───────────────────────────────────────────────────────────────────

storage.get("/quota", async (c) => {
  try {
    return c.json(await r2.getQuota());
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

export default storage;
