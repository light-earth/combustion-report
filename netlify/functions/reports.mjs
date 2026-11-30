// 보고서 저장·불러오기·삭제 서버 코드 (Netlify Functions + Netlify Blobs)
//   GET  /api/reports?classCode=...        → 그 반의 제출된 보고서 목록
//   GET  /api/reports?classCode=...&id=... → 보고서 하나
//   POST /api/reports {action:'save', report}            → 보고서 저장(새로 만들기·고치기)
//   POST /api/reports {action:'upload', data}            → 그래프 사진 저장, 사진 열쇠(key) 돌려줌
//   POST /api/reports {action:'delete', ids, classCode, password} → 보고서 삭제(선생님 비밀번호 필요)
import { getStore } from '@netlify/blobs';

// 삭제 비밀번호: Netlify 환경 변수 DELETE_PASSWORD 가 있으면 그 값을, 없으면 9090 을 씁니다.
const PASSWORD = () => (globalThis.Netlify?.env?.get('DELETE_PASSWORD')) || process.env.DELETE_PASSWORD || '9090';

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

const reportsStore = () => getStore({ name: 'reports', consistency: 'strong' });
const imagesStore = () => getStore({ name: 'graphs', consistency: 'strong' });

const classKey = (c) => encodeURIComponent(String(c || '').slice(0, 40) || '_');
const validId = (id) => typeof id === 'string' && /^[a-z0-9]{6,40}$/i.test(id);

export default async (req) => {
  try {
    if (req.method === 'GET') {
      const url = new URL(req.url);
      const cls = classKey(url.searchParams.get('classCode'));
      const id = url.searchParams.get('id');
      const store = reportsStore();
      if (id) {
        if (!validId(id)) return json({ ok: false, error: 'bad id' }, 400);
        const r = await store.get(`${cls}/${id}`, { type: 'json' });
        return json({ ok: true, report: r || null });
      }
      const { blobs } = await store.list({ prefix: `${cls}/` });
      const reports = (await Promise.all(blobs.map((b) => store.get(b.key, { type: 'json' })))).filter(Boolean);
      return json({ ok: true, reports });
    }

    if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
    const body = await req.json();

    if (body.action === 'upload') {
      const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(body.data || '');
      if (!m) return json({ ok: false, error: 'bad image' }, 400);
      const bytes = Buffer.from(m[2], 'base64');
      if (bytes.length > 3 * 1024 * 1024) return json({ ok: false, error: 'too big' }, 413);
      const key = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
      await imagesStore().set(key, ab, { metadata: { type: `image/${m[1]}` } });
      return json({ ok: true, key });
    }

    if (body.action === 'save') {
      const r = body.report;
      if (!r || !validId(r.id)) return json({ ok: false, error: 'bad report' }, 400);
      const text = JSON.stringify(r);
      if (text.length > 300000) return json({ ok: false, error: 'too big' }, 413);
      const clean = {
        id: r.id,
        classCode: String(r.classCode || '').slice(0, 40),
        groupName: String(r.groupName || '').slice(0, 20),
        groupSort: Number.isFinite(r.groupSort) ? r.groupSort : 999,
        topic: String(r.topic || '').slice(0, 120),
        hypothesis: String(r.hypothesis || '').slice(0, 600),
        status: 'submitted',
        answers: r.answers && typeof r.answers === 'object' ? r.answers : {},
        updatedAt: Date.now(),
      };
      await reportsStore().setJSON(`${classKey(clean.classCode)}/${clean.id}`, clean);
      return json({ ok: true });
    }

    if (body.action === 'delete') {
      if (String(body.password || '') !== PASSWORD()) return json({ ok: false, error: 'password' }, 403);
      const ids = (Array.isArray(body.ids) ? body.ids : []).filter(validId);
      const cls = classKey(body.classCode);
      const store = reportsStore();
      const images = imagesStore();
      for (const id of ids) {
        const r = await store.get(`${cls}/${id}`, { type: 'json' });
        const res = r?.answers?.result || {};
        const keys = [...(res.base?.graphs || []), ...(res.new?.graphs || [])]
          .filter((g) => typeof g === 'string' && g.startsWith('img:')).map((g) => g.slice(4));
        await Promise.all(keys.map((k) => images.delete(k)));
        await store.delete(`${cls}/${id}`);
      }
      return json({ ok: true, deleted: ids.length });
    }

    return json({ ok: false, error: 'unknown action' }, 400);
  } catch (err) {
    console.error(err);
    return json({ ok: false, error: 'server' }, 500);
  }
};

export const config = { path: '/api/reports' };
