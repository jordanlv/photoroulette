// Mobile-safe client-side photo compression & batched upload pipeline.
// Keeps phone RAM low even when selecting 50-200+ full-resolution camera photos.

const MAX_DIMENSION = 1280;
const JPEG_QUALITY = 0.82;

async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      };
    } catch {
      // Fallback to <img> element below
    }
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Format image non pris en charge'));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

export async function compressPhoto(file) {
  const decoded = await decodeImage(file);
  try {
    let { width, height } = decoded;
    if (!width || !height) {
      throw new Error('Dimensions image invalides');
    }

    if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
      const scale = MAX_DIMENSION / Math.max(width, height);
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(decoded.source, 0, 0, width, height);

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Échec compression JPEG'))),
        'image/jpeg',
        JPEG_QUALITY
      );
    });

    // Help Safari release canvas backing memory immediately
    canvas.width = 1;
    canvas.height = 1;

    return blob;
  } finally {
    decoded.cleanup();
  }
}

export async function uploadPhotosBatch(files, { uploadOne, onProgress, concurrency = 2 }) {
  const list = Array.from(files);
  const total = list.length;
  let completed = 0;
  let succeeded = 0;
  let failed = 0;
  const uploaded = [];
  let cursor = 0;

  const worker = async () => {
    while (cursor < total) {
      const idx = cursor++;
      const file = list[idx];
      try {
        const blob = await compressPhoto(file);
        // Retry once on transient Wi-Fi hiccup
        let res;
        try {
          res = await uploadOne(blob);
        } catch {
          res = await uploadOne(blob);
        }
        uploaded.push(res.photo);
        succeeded += 1;
      } catch (err) {
        console.warn('Skipping unreadable/failed photo:', file?.name, err);
        failed += 1;
      } finally {
        completed += 1;
        onProgress?.({ completed, total, succeeded, failed });
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, total) }, () => worker());
  await Promise.all(workers);

  return { uploaded, succeeded, failed, total };
}
