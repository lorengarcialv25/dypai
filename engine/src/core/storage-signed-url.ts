/** Route browser transfers through our file proxy without changing signed bytes.
 * The proxy restores the original R2 Host before forwarding to S3.
 * Signing must use path-style addressing: the bucket belongs in the path,
 * because the proxy's upstream Host is the account endpoint, not a bucket host.
 */
export function rewriteStorageSignedUrl(url: string): string {
  const proxyHost = process.env.R2_SIGNED_URL_PROXY_HOST?.trim();
  if (!proxyHost) return url;
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(proxyHost)) {
    throw new Error("R2_SIGNED_URL_PROXY_HOST must be a hostname without a scheme or path");
  }

  // Replace only the authority. URL serialization can normalize signed paths;
  // keeping the original suffix also preserves encoding and query ordering.
  return url.replace(
    /^https:\/\/[a-z0-9-]+\.r2\.cloudflarestorage\.com(?=\/|\?|#|$)/i,
    `https://${proxyHost}`,
  );
}
