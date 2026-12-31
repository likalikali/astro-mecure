import type { APIRoute } from 'astro';
import uploadHandler, { MAX_CLOUD_IMAGE_BYTES } from '../../../scripts/cloud-admin-upload-handler.js';

export const POST: APIRoute = async ({ request }) => {
  const headers = new Headers();
  let status = 200;
  let body = '';
  const response = {
    setHeader(key: string, value: string) { headers.set(key, value); },
    set statusCode(value: number) { status = value; },
    end(value: string) { body = value; },
  };

  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > MAX_CLOUD_IMAGE_BYTES + 256 * 1024) {
    return new Response(JSON.stringify({ error: '单张图片超过 4MB，请压缩后再上传。' }), {
      status: 413,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  let bytes: Buffer;
  let filename = 'pasted-image.png';
  let mime = '';
  let slug = '';
  let alt = '';
  const contentType = request.headers.get('content-type') || '';

  try {
    if (contentType.startsWith('multipart/form-data')) {
      const form = await request.formData();
      const file = form.get('file');
      if (!(file instanceof File)) {
        return new Response(JSON.stringify({ error: '请选择或粘贴一张图片' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
      if (file.size > MAX_CLOUD_IMAGE_BYTES) {
        return new Response(JSON.stringify({ error: '单张图片超过 4MB，请压缩后再上传。' }), {
          status: 413,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
      bytes = Buffer.from(await file.arrayBuffer());
      filename = file.name || filename;
      mime = file.type || '';
      slug = String(form.get('slug') || '');
      alt = String(form.get('alt') || '');
    } else {
      const url = new URL(request.url);
      bytes = Buffer.from(await request.arrayBuffer());
      filename = url.searchParams.get('filename') || filename;
      mime = contentType.split(';')[0].trim();
      slug = url.searchParams.get('slug') || '';
      alt = url.searchParams.get('alt') || '';
    }
  } catch {
    return new Response(JSON.stringify({ error: '无法读取上传的图片数据' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  await uploadHandler(
    {
      method: request.method,
      url: request.url,
      headers: Object.fromEntries(request.headers),
      bytes,
      filename,
      mime,
      slug,
      alt,
    },
    response
  );
  return new Response(body, { status, headers });
};

export const ALL: APIRoute = async () => new Response(JSON.stringify({ error: '仅支持 POST 上传图片' }), {
  status: 405,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});
