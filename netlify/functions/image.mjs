// 그래프 사진 보여 주기:  GET /api/image?key=...
import { getStore } from '@netlify/blobs';

export default async (req) => {
  const key = new URL(req.url).searchParams.get('key') || '';
  if (!/^[a-z0-9]{6,40}$/i.test(key)) return new Response('bad key', { status: 400 });
  const res = await getStore({ name: 'graphs', consistency: 'strong' }).getWithMetadata(key, { type: 'arrayBuffer' });
  if (!res) return new Response('not found', { status: 404 });
  return new Response(res.data, {
    headers: {
      'content-type': res.metadata?.type || 'image/jpeg',
      'cache-control': 'public, max-age=31536000, immutable',
    },
  });
};

export const config = { path: '/api/image' };
