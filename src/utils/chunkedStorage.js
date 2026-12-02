// src/utils/chunkedStorage.js
// Transparent unlimited-size file upload & streaming reassembly on top of Supabase Storage.
// Files <= 35 MB upload as a single object; larger files (or any file hitting a 413 size limit)
// automatically split into 20 MB binary parts + a JSON manifest and reassemble in-browser.

import { supabase } from "../supabaseClient.js";

export const CHUNK_THRESHOLD_BYTES = 35 * 1024 * 1024; // 35 MB
export const CHUNK_SIZE_BYTES = 20 * 1024 * 1024;      // 20 MB per chunk

export function isChunkedManifestUrl(url) {
  return typeof url === "string" && /_manifest\.json(\?.*)?$/i.test(url);
}

function isSizeLimitError(err) {
  if (!err) return false;
  const msg = String(err.message || err.error || err.statusCode || err || "").toLowerCase();
  return (
    msg.includes("exceeded the maximum allowed size") ||
    msg.includes("payload too large") ||
    msg.includes("entity too large") ||
    msg.includes("413")
  );
}

async function resolveStorageSignedUrl(bucket, rawUrl) {
  try {
    let storagePath = null;
    const pubMarker = `/storage/v1/object/public/${bucket}/`;
    const signMarker = `/storage/v1/object/sign/${bucket}/`;
    const shortMarker = `/${bucket}/`;

    if (rawUrl.includes(pubMarker)) {
      storagePath = rawUrl.split(pubMarker)[1]?.split("?")[0];
    } else if (rawUrl.includes(signMarker)) {
      storagePath = rawUrl.split(signMarker)[1]?.split("?")[0];
    } else if (rawUrl.includes(shortMarker)) {
      storagePath = rawUrl.split(shortMarker)[1]?.split("?")[0];
    }

    if (!storagePath) return rawUrl;
    const decodedPath = decodeURIComponent(storagePath);
    const { data, error } = await supabase.storage.from(bucket).createSignedUrl(decodedPath, 7200);
    if (!error && data?.signedUrl) return data.signedUrl;
  } catch (_) {}
  return rawUrl;
}

async function fetchWithRetry(url, { bucket = "pdfs", attemptLimit = 3, timeoutMs = 45000 } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= attemptLimit; attempt++) {
    let targetUrl = url;
    if (attempt >= 2 && url.includes("/storage/v1/object/")) {
      targetUrl = await resolveStorageSignedUrl(bucket, url);
    }
    if (attempt > 1) {
      await new Promise((r) => setTimeout(r, attempt * 600));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const fetchUrl = attempt > 1
        ? `${targetUrl}${targetUrl.includes("?") ? "&" : "?"}_r=${Date.now()}`
        : targetUrl;

      const res = await fetch(fetchUrl, {
        signal: controller.signal,
        mode: "cors",
        headers: { Accept: "*/*" },
      });
      clearTimeout(timer);
      if (!res.ok) {
        throw new Error(`Storage responded with HTTP ${res.status}: ${res.statusText}`);
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
    }
  }
  throw lastErr || new Error("Network download failed");
}

/**
 * Uploads any File/Blob to Supabase Storage. Automatically switches to 20 MB chunked
 * upload + manifest for files > 35 MB (or if single-shot upload hits a 413 size cap).
 * Returns { url, error } where url is the public file or manifest URL.
 */
export async function uploadSmartStorageFile(bucket, baseName, file, onProgress = null) {
  if (!file) return { url: null, error: null };

  const ext = ((file.name && file.name.includes(".")) ? file.name.split(".").pop() : "bin")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "") || "bin";
  const mimeType = file.type || (ext === "pdf" ? "application/pdf" : "application/octet-stream");

  const uploadChunks = async (chunkSizeBytes) => {
    const totalSize = file.size;
    const totalChunks = Math.max(1, Math.ceil(totalSize / chunkSizeBytes));
    const chunkUrls = [];

    for (let i = 0; i < totalChunks; i++) {
      const start = i * chunkSizeBytes;
      const end = Math.min(totalSize, start + chunkSizeBytes);
      const sliceBlob = file.slice(start, end, "application/octet-stream");
      const partName = `${baseName}_part_${String(i + 1).padStart(3, "0")}.bin`;

      if (onProgress) {
        const pct = Math.min(95, Math.round((i / totalChunks) * 95));
        onProgress({
          stage: "uploading",
          percent: pct,
          detail: `Uploading part ${i + 1} of ${totalChunks} (${(sliceBlob.size / (1024 * 1024)).toFixed(1)} MB)...`,
        });
      }

      let uploadErr = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const { error } = await supabase.storage.from(bucket).upload(partName, sliceBlob, {
          upsert: true,
          contentType: "application/octet-stream",
        });
        if (!error) {
          uploadErr = null;
          break;
        }
        uploadErr = error;
        // If even 20 MB hit a smaller proxy cap, propagate immediately so caller can shrink
        if (isSizeLimitError(error) && chunkSizeBytes > 5 * 1024 * 1024) {
          return { retrySmaller: true, error };
        }
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, attempt * 1000));
        }
      }

      if (uploadErr) {
        return { error: uploadErr };
      }

      const partUrl = supabase.storage.from(bucket).getPublicUrl(partName).data.publicUrl;
      chunkUrls.push(partUrl);
    }

    const manifestObj = {
      type: "chunked_file",
      originalName: file.name || `${baseName}.${ext}`,
      ext,
      mimeType,
      totalSize,
      chunkCount: chunkUrls.length,
      chunks: chunkUrls,
    };

    const manifestName = `${baseName}__${ext}_manifest.json`;
    const manifestBlob = new Blob([JSON.stringify(manifestObj)], { type: "application/json" });
    const { error: manifestErr } = await supabase.storage.from(bucket).upload(manifestName, manifestBlob, {
      upsert: true,
      contentType: "application/json",
    });

    if (manifestErr) {
      return { error: manifestErr };
    }

    if (onProgress) {
      onProgress({
        stage: "uploaded",
        percent: 100,
        detail: `Uploaded ${totalChunks} parts successfully`,
      });
    }

    const manifestUrl = supabase.storage.from(bucket).getPublicUrl(manifestName).data.publicUrl;
    return { url: manifestUrl, error: null };
  };

  // Try direct upload when <= 35 MB
  if (file.size <= CHUNK_THRESHOLD_BYTES) {
    if (onProgress) {
      onProgress({
        stage: "uploading",
        percent: 15,
        detail: `Uploading ${file.name || "file"} (${(file.size / (1024 * 1024)).toFixed(1)} MB)...`,
      });
    }
    const directName = `${baseName}.${ext}`;
    const { error } = await supabase.storage.from(bucket).upload(directName, file, {
      upsert: true,
      contentType: mimeType,
    });
    if (!error) {
      if (onProgress) {
        onProgress({ stage: "uploaded", percent: 100, detail: "Upload complete" });
      }
      return {
        url: supabase.storage.from(bucket).getPublicUrl(directName).data.publicUrl,
        error: null,
      };
    }
    if (!isSizeLimitError(error)) {
      return { url: null, error };
    }
    // Fell through on size error: fall back to chunked upload seamlessly!
  }

  // Chunked upload path (handles any file size)
  let currentChunkSize = CHUNK_SIZE_BYTES;
  while (currentChunkSize >= 4 * 1024 * 1024) {
    const res = await uploadChunks(currentChunkSize);
    if (res.retrySmaller) {
      currentChunkSize = Math.floor(currentChunkSize / 2);
      continue;
    }
    if (res.error) {
      return { url: null, error: res.error };
    }
    return { url: res.url, error: null };
  }

  return { url: null, error: new Error("Upload failed after adaptive chunk resizing.") };
}

/**
 * Fetches either a single file or reassembles a `_manifest.json` chunked file into
 * a contiguous ArrayBuffer, with bounded parallel chunk fetching and retries.
 */
export async function fetchSmartDocumentBuffer(rawUrl, { bucket = "pdfs", onProgress = null } = {}) {
  if (!rawUrl) throw new Error("No document URL provided");

  const initialRes = await fetchWithRetry(rawUrl, { bucket, attemptLimit: 3, timeoutMs: 30000 });
  const contentType = (initialRes.headers.get("content-type") || "").toLowerCase();
  const isLikelyManifest = isChunkedManifestUrl(rawUrl) || contentType.includes("application/json");

  const firstBuffer = await initialRes.arrayBuffer();

  // Check if payload is actually a chunked manifest JSON
  let manifest = null;
  if (isLikelyManifest || firstBuffer.byteLength < 512 * 1024) {
    try {
      const headBytes = new Uint8Array(firstBuffer, 0, Math.min(32, firstBuffer.byteLength));
      const headStr = new TextDecoder().decode(headBytes).trimStart();
      if (headStr.startsWith("{")) {
        const parsed = JSON.parse(new TextDecoder().decode(firstBuffer));
        if (parsed && (parsed.type === "chunked_file" || parsed.type === "chunked_pdf") && Array.isArray(parsed.chunks)) {
          manifest = parsed;
        }
      }
    } catch (_) {}
  }

  if (!manifest) {
    return firstBuffer;
  }

  const chunkUrls = manifest.chunks;
  const totalChunks = chunkUrls.length;
  if (totalChunks === 0) {
    throw new Error("Chunked document manifest has no parts.");
  }

  const chunkBuffers = new Array(totalChunks);
  let completed = 0;
  let nextIdx = 0;
  const CONCURRENCY = Math.min(3, totalChunks);

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= totalChunks) break;
      const chunkRes = await fetchWithRetry(chunkUrls[idx], {
        bucket,
        attemptLimit: 4,
        timeoutMs: 45000,
      });
      chunkBuffers[idx] = new Uint8Array(await chunkRes.arrayBuffer());
      completed += 1;
      if (onProgress) {
        onProgress({
          completed,
          total: totalChunks,
          percent: Math.round((completed / totalChunks) * 100),
        });
      }
    }
  };

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  const totalLength = chunkBuffers.reduce((acc, buf) => acc + (buf?.byteLength || 0), 0);
  const assembled = new Uint8Array(totalLength);
  let offset = 0;
  for (let i = 0; i < totalChunks; i++) {
    const part = chunkBuffers[i];
    if (part) {
      assembled.set(part, offset);
      offset += part.byteLength;
    }
  }

  return assembled.buffer;
}

/**
 * Best-effort cleanup of Supabase storage objects (including chunked parts) for a URL.
 */
export async function deleteSmartStorageFile(bucket, url) {
  if (!url || typeof url !== "string") return;
  try {
    const marker = `/storage/v1/object/public/${bucket}/`;
    if (!url.includes(marker)) return;
    const objectPath = decodeURIComponent(url.split(marker)[1].split("?")[0]);
    const filesToDelete = [objectPath];

    if (isChunkedManifestUrl(url)) {
      try {
        const res = await fetch(url);
        if (res.ok) {
          const manifest = await res.json();
          if (Array.isArray(manifest?.chunks)) {
            manifest.chunks.forEach((cu) => {
              if (cu.includes(marker)) {
                filesToDelete.push(decodeURIComponent(cu.split(marker)[1].split("?")[0]));
              }
            });
          }
        }
      } catch (_) {}
    }

    await supabase.storage.from(bucket).remove(filesToDelete);
  } catch (_) {}
}
