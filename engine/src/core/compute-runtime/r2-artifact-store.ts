import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type GetObjectOutput,
} from "@aws-sdk/client-s3";
import type { ComputeArtifact } from "./contracts";
import {
  computeArtifactObjectKey,
  decodeComputeArtifactBundle,
  encodeComputeArtifactBundle,
} from "./artifact-bundle";
import type { ComputeArtifactPutResult, ComputeArtifactStore } from "./artifact-store";

export interface R2ComputeArtifactStoreConfig {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

interface S3Sender {
  send(command: unknown): Promise<any>;
}

function isMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as Record<string, any>;
  return value.name === "NoSuchKey" || value.$metadata?.httpStatusCode === 404;
}

function isPreconditionFailed(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as Record<string, any>;
  return value.name === "PreconditionFailed" || value.$metadata?.httpStatusCode === 412;
}

async function bodyBytes(output: GetObjectOutput): Promise<Uint8Array> {
  if (!output.Body) throw new Error("R2 artifact object has no body");
  const body = output.Body as { transformToByteArray?: () => Promise<Uint8Array> };
  if (typeof body.transformToByteArray === "function") return body.transformToByteArray();
  throw new Error("R2 artifact body cannot be converted to bytes");
}

export function loadR2ComputeArtifactStoreConfig(
  env: Record<string, string | undefined> = process.env,
): R2ComputeArtifactStoreConfig {
  const config = {
    endpoint: env.DYPAI_COMPUTE_R2_ENDPOINT || "",
    bucket: env.DYPAI_COMPUTE_ARTIFACT_BUCKET || "",
    accessKeyId: env.DYPAI_COMPUTE_R2_ACCESS_KEY_ID || "",
    secretAccessKey: env.DYPAI_COMPUTE_R2_SECRET_ACCESS_KEY || "",
    sessionToken: env.DYPAI_COMPUTE_R2_SESSION_TOKEN || undefined,
  };
  for (const [key, value] of Object.entries(config).filter(([key]) => key !== "sessionToken")) {
    if (!value) throw new Error(`Missing dedicated compute R2 setting: ${key}`);
  }
  const endpoint = new URL(config.endpoint);
  if (endpoint.protocol !== "https:") throw new Error("Compute R2 endpoint must use HTTPS");
  return config;
}

export class R2ComputeArtifactStore implements ComputeArtifactStore {
  private readonly client: S3Sender;

  constructor(
    private readonly config: R2ComputeArtifactStoreConfig,
    client?: S3Sender,
  ) {
    this.client = client || new S3Client({
      region: "auto",
      endpoint: config.endpoint,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
      },
    });
  }

  async get(artifactHash: string): Promise<ComputeArtifact | null> {
    const key = computeArtifactObjectKey(artifactHash);
    let output: GetObjectOutput;
    try {
      output = await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key: key }));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    const bundleHash = output.Metadata?.["bundle-sha256"];
    if (!bundleHash) throw new Error("R2 artifact is missing bundle-sha256 metadata");
    return decodeComputeArtifactBundle(await bodyBytes(output), artifactHash, bundleHash);
  }

  async put(artifact: ComputeArtifact): Promise<ComputeArtifactPutResult> {
    const bundle = encodeComputeArtifactBundle(artifact);
    const key = computeArtifactObjectKey(bundle.artifactHash);
    try {
      await this.client.send(new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        Body: bundle.bytes,
        ContentType: "application/vnd.dypai.compute-artifact+json",
        ChecksumSHA256: Buffer.from(bundle.bundleHash, "hex").toString("base64"),
        IfNoneMatch: "*",
        Metadata: {
          "artifact-sha256": bundle.artifactHash,
          "bundle-sha256": bundle.bundleHash,
          format: bundle.format,
          runtime: artifact.manifest.runtime,
        },
      }));
      await this.verifyStoredBundle(bundle.artifactHash, bundle.bundleHash, bundle.bytes.byteLength);
      return { artifactHash: bundle.artifactHash, bundleHash: bundle.bundleHash, created: true };
    } catch (error) {
      if (!isPreconditionFailed(error)) throw error;
      const existing = await this.get(bundle.artifactHash);
      if (!existing) throw new Error("R2 reported an existing artifact that could not be read");
      const head = await this.client.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }));
      if (head.Metadata?.["bundle-sha256"] !== bundle.bundleHash) {
        throw new Error("R2 immutable artifact collision detected");
      }
      return { artifactHash: bundle.artifactHash, bundleHash: bundle.bundleHash, created: false };
    }
  }

  private async verifyStoredBundle(artifactHash: string, bundleHash: string, bundleBytes: number): Promise<void> {
    const key = computeArtifactObjectKey(artifactHash);
    const head = await this.client.send(new HeadObjectCommand({
      Bucket: this.config.bucket,
      Key: key,
      ChecksumMode: "ENABLED",
    }));
    if (head.Metadata?.["artifact-sha256"] !== artifactHash) {
      throw new Error("R2 artifact metadata identity mismatch");
    }
    if (head.Metadata?.["bundle-sha256"] !== bundleHash) {
      throw new Error("R2 artifact metadata bundle hash mismatch");
    }
    if (Number(head.ContentLength) !== bundleBytes) {
      throw new Error("R2 artifact bundle size mismatch");
    }
    // HEAD validates metadata and size; a full read additionally verifies the
    // bundle checksum, source checksum and immutable artifact identity.
    const stored = await this.get(artifactHash);
    if (!stored) throw new Error("R2 artifact disappeared after upload");
  }
}
