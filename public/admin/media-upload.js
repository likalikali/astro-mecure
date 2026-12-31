const SUPPORTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);
const DEFAULT_COMPRESS_THRESHOLD = 2.4 * 1024 * 1024;
const DEFAULT_MAX_BYTES = 3.9 * 1024 * 1024;
const DEFAULT_MAX_DIMENSION = 2400;

export function extractImageFiles(dataTransfer) {
  if (!dataTransfer) return [];
  const files = [];
  if (dataTransfer.items && dataTransfer.items.length) {
    for (const item of dataTransfer.items) {
      if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  if (!files.length && dataTransfer.files && dataTransfer.files.length) {
    for (const file of dataTransfer.files) {
      if ((file.type && file.type.startsWith('image/')) || /\.(png|jpe?g|webp|gif)$/i.test(file.name || '')) {
        files.push(file);
      }
    }
  }
  return files;
}

function loadBitmap(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('无法解析该图片')); };
    img.src = url;
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise(resolve => canvas.toBlob(blob => resolve(blob), type, quality));
}

export async function prepareImageForUpload(file, {
  compressThreshold = DEFAULT_COMPRESS_THRESHOLD,
  maxBytes = DEFAULT_MAX_BYTES,
  maxDimension = DEFAULT_MAX_DIMENSION,
} = {}) {
  const mime = (file.type || '').toLowerCase() === 'image/jpg' ? 'image/jpeg' : (file.type || '').toLowerCase();
  if (mime && !SUPPORTED_IMAGE_TYPES.has(mime)) {
    throw new Error('仅支持 PNG、JPEG、WebP、GIF 图片格式（不支持 SVG / AVIF）');
  }
  if (mime === 'image/gif') {
    if (file.size > maxBytes) throw new Error('GIF 动图超过 4MB，请适当压缩后再上传');
    return file;
  }
  if (file.size <= compressThreshold) return file;

  let img;
  try { img = await loadBitmap(file); } catch {
    if (file.size <= maxBytes) return file;
    throw new Error('图片过大且无法在浏览器自动压缩，请缩小尺寸至 4MB 以内后重试');
  }

  let width = img.naturalWidth || img.width;
  let height = img.naturalHeight || img.height;
  if (Math.max(width, height) > maxDimension) {
    const scale = maxDimension / Math.max(width, height);
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return file;
  ctx.drawImage(img, 0, 0, width, height);

  const candidates = [
    ['image/webp', 0.86, '.webp'],
    ['image/webp', 0.74, '.webp'],
    ['image/jpeg', 0.82, '.jpg'],
    ['image/jpeg', 0.68, '.jpg'],
  ];
  const baseName = (file.name || 'pasted-image').replace(/\.[^.]+$/, '');
  for (const [targetType, quality, ext] of candidates) {
    const blob = await canvasToBlob(canvas, targetType, quality);
    if (blob && blob.size > 0 && blob.size <= maxBytes) {
      if (blob.size >= file.size && file.size <= maxBytes) return file;
      return new File([blob], `${baseName}${ext}`, { type: blob.type || targetType });
    }
  }
  if (file.size <= maxBytes) return file;
  throw new Error('图片压缩后仍超过 4MB，请适当缩小分辨率后重试');
}

export async function uploadImageFile(file, { slug = '', alt = '' } = {}) {
  const ready = await prepareImageForUpload(file);
  const form = new FormData();
  form.append('file', ready, ready.name || 'pasted-image.png');
  if (slug) form.append('slug', slug);
  if (alt) form.append('alt', alt);

  let res;
  try {
    res = await fetch('/api/admin-upload', {
      method: 'POST',
      body: form,
      cache: 'no-store',
    });
  } catch {
    throw new Error('图片上传网络中断，请检查网络后重试。');
  }
  const result = await res.json().catch(() => ({ error: '图片上传接口未返回完整结果' }));
  if (!res.ok) {
    const err = new Error(result.error || '图片上传失败');
    err.status = res.status;
    err.missingEnv = result.missingEnv;
    throw err;
  }
  return result;
}

export function insertTextAtCursor(textarea, text) {
  const scroll = textarea.scrollTop;
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  textarea.focus();
  textarea.setSelectionRange(start, end);
  if (!document.execCommand('insertText', false, text)) {
    textarea.setRangeText(text, start, end, 'end');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }
  textarea.scrollTop = scroll;
}

export function replacePlaceholderInTextarea(textarea, placeholder, replacement) {
  const value = textarea.value;
  const index = value.indexOf(placeholder);
  if (index === -1) return false;
  const selStart = textarea.selectionStart;
  const selEnd = textarea.selectionEnd;
  const scroll = textarea.scrollTop;
  const delta = replacement.length - placeholder.length;

  textarea.value = value.slice(0, index) + replacement + value.slice(index + placeholder.length);

  const adjust = pos => {
    if (pos <= index) return pos;
    if (pos >= index + placeholder.length) return pos + delta;
    return index + replacement.length;
  };
  textarea.setSelectionRange(adjust(selStart), adjust(selEnd));
  textarea.scrollTop = scroll;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}
