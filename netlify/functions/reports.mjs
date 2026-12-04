// 보고서 서버 코드 (Netlify Functions + Netlify Blobs)
// 같은 모둠은 하나의 보고서를 함께 쓰고, 질문(항목)마다 따로 저장해서 서로 덮어쓰지 않게 합니다.
//
// 저장 구조 (Netlify Blobs 'reports' 저장소)
//   G/{반}/{모둠}/meta        보고서 상태 { status: 'draft' | 'submitted', createdAt, submittedAt }
//   G/{반}/{모둠}/s/{항목}    항목 내용 { value, at }   항목: group, topic, hypo, vars, materials, method, result, concl
//   G/{반}/{모둠}/chat        AI 대화 기록 [ { id, role, text, by, t } ]
//   {반}/{예전보고서ID}           예전 방식(항목 분리 전) 보고서 — 대시보드·삭제만 지원
//
//   GET  /api/reports?classCode=..             → 제출된 보고서 목록(대시보드)
//   GET  /api/reports?classCode=..&group=3     → 3모둠 보고서(작성 중 포함, 함께 쓰기용)
//   GET  /api/reports?classCode=..&id=r...     → 예전 방식 보고서 하나
//   POST {action:'section', classCode, group, qid, value}  → 항목 하나 저장
//   POST {action:'chat', classCode, group, messages}       → AI 대화 메시지 이어 붙이기
//   POST {action:'submit', classCode, group}               → 대시보드에 올리기
//   POST {action:'upload', data}                           → 그래프 사진 저장
//   POST {action:'delete', ids:[하나], classCode, password} → 보고서 한 개 삭제(선생님 비밀번호)
import { getStore } from '@netlify/blobs';

const PASSWORD = () => (globalThis.Netlify?.env?.get('DELETE_PASSWORD')) || process.env.DELETE_PASSWORD || '9090';
const QIDS = ['group', 'topic', 'hypo', 'vars', 'materials', 'method', 'result', 'concl'];

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

const reportsStore = () => getStore({ name: 'reports', consistency: 'strong' });
const imagesStore = () => getStore({ name: 'graphs', consistency: 'strong' });

// 저장 키에는 영문·숫자·- 만 쓰고, 한글 등은 _코드_ 로 바꿈 (예: '신길초6-8' → '_c2e0__ae38__cd08_6-8')
// ※ % 가 들어간 키는 저장은 되지만 목록에서 찾지 못하는 문제가 있었음
const enc = (s) => Array.from(String(s ?? '')).map((ch) => (/[A-Za-z0-9-]/.test(ch) ? ch : `_${ch.codePointAt(0).toString(16)}_`)).join('');
const dec = (s) => String(s ?? '').replace(/_([0-9a-f]{1,6})_/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
const classKey = (c) => enc(String(c || '').slice(0, 40)) || '_';
const validId = (id) => typeof id === 'string' && /^[a-z0-9]{6,40}$/i.test(id);
// 모둠: 숫자(3)나 이름(사랑) 모두 가능, 10자까지
function groupKey(v) {
  let s = String(v ?? '').trim().replace(/\s+/g, ' ').replace(/\s*모둠$/, '').slice(0, 10);
  if (/^\d+$/.test(s)) s = String(Number(s));
  return s;
}
const validGroup = (g) => typeof g === 'string' && g.length >= 1 && g.length <= 10 && !/[\/]/.test(g);
const gp = (cls, g) => `G/${cls}/${enc(g)}/`;

function imageKeys(answers) {
  const res = answers?.result || {};
  return [...(res.base?.graphs || []), ...(res.new?.graphs || [])]
    .filter((x) => typeof x === 'string' && x.startsWith('img:')).map((x) => x.slice(4));
}

// 한 모둠의 항목들을 모아 보고서 하나로 합치기
async function assemble(store, cls, g, keys) {
  const prefix = gp(cls, g);
  const list = keys || (await store.list({ prefix })).blobs.map((b) => b.key);
  if (!list.length) return null;
  const answers = {};
  const sectionsAt = {};
  let meta = null;
  let chat = [];
  let presence = {};
  await Promise.all(list.map(async (key) => {
    const rest = key.slice(prefix.length);
    if (rest === 'meta') meta = await store.get(key, { type: 'json' });
    else if (rest === 'chat') chat = (await store.get(key, { type: 'json' })) || [];
    else if (rest === 'presence') presence = (await store.get(key, { type: 'json' })) || {};
    else if (rest.startsWith('s/')) {
      const q = rest.slice(2);
      const sec = await store.get(key, { type: 'json' });
      if (sec && QIDS.includes(q)) { answers[q] = sec.value; sectionsAt[q] = sec.at; }
    }
  }));
  if (!meta && !Object.keys(answers).length) return null;
  // 지금 어떤 항목을 누가 쓰고 있는지 (45초 안에 신호가 온 것만, 몇 초 전인지 함께)
  const now = Date.now();
  const writing = {};
  for (const [q, p] of Object.entries(presence)) if (p && now - p.t < 45000) writing[q] = { by: p.by, ago: now - p.t };
  answers.concl = { ...(answers.concl || {}), chat };
  const updatedAt = Math.max(0, ...Object.values(sectionsAt), ...chat.map((m) => m.t || 0));
  return {
    id: `g${encodeURIComponent(g)}`,
    group: g,
    classCode: cls === '_' ? '' : dec(cls),
    groupName: `${g}모둠`,
    groupSort: /^\d+$/.test(g) ? Number(g) : 999,
    topic: String(answers.topic?.title || answers.topic?.text || '').slice(0, 120),
    hypothesis: String(answers.hypo?.text || '').slice(0, 600),
    status: meta?.status || 'draft',
    submittedAt: meta?.submittedAt || null,
    answers,
    sectionsAt,
    writing,
    updatedAt,
  };
}

export default async (req) => {
  try {
    const store = reportsStore();

    if (req.method === 'GET') {
      const url = new URL(req.url);
      const cls = classKey(url.searchParams.get('classCode'));
      const id = url.searchParams.get('id');
      const group = url.searchParams.has('group') ? groupKey(url.searchParams.get('group')) : null;

      if (url.searchParams.has('debugKeys')) {
        const { blobs } = await store.list({ prefix: 'G/' });
        return json({ ok: true, count: blobs.length, keys: blobs.map((b) => b.key).slice(-300) });
      }
      if (group !== null) {
        if (!validGroup(group)) return json({ ok: false, error: 'bad group' }, 400);
        return json({ ok: true, report: await assemble(store, cls, group) });
      }
      if (id) {
        if (!validId(id)) return json({ ok: false, error: 'bad id' }, 400);
        return json({ ok: true, report: (await store.get(`${cls}/${id}`, { type: 'json' })) || null });
      }

      // 대시보드: 제출된 모둠 보고서 + 예전 방식 보고서
      const [groupKeys, legacyKeys] = await Promise.all([
        store.list({ prefix: `G/${cls}/` }),
        store.list({ prefix: `${cls}/` }),
      ]);
      const byGroup = new Map();
      for (const b of groupKeys.blobs) {
        let g;
        try { g = dec(b.key.split('/')[2]); } catch { continue; }
        if (!validGroup(g)) continue;
        if (!byGroup.has(g)) byGroup.set(g, []);
        byGroup.get(g).push(b.key);
      }
      const groups = (await Promise.all([...byGroup].map(([g, keys]) => assemble(store, cls, g, keys))))
        .filter((r) => r && r.status === 'submitted');
      const legacy = (await Promise.all(legacyKeys.blobs
        .filter((b) => b.key.split('/').length === 2)
        .map((b) => store.get(b.key, { type: 'json' })))).filter(Boolean);
      return json({ ok: true, reports: [...groups, ...legacy] });
    }

    if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
    const body = await req.json();
    const cls = classKey(body.classCode);
    const g = groupKey(body.group);

    if (body.action === 'section') {
      if (!validGroup(g) || !QIDS.includes(body.qid)) return json({ ok: false, error: 'bad section' }, 400);
      const value = body.value && typeof body.value === 'object' ? body.value : {};
      if (body.qid === 'concl') delete value.chat; // 대화는 따로 저장
      if (JSON.stringify(value).length > 200000) return json({ ok: false, error: 'too big' }, 413);
      const at = Date.now();
      await store.setJSON(`${gp(cls, g)}s/${body.qid}`, { value, at });
      const meta = await store.get(`${gp(cls, g)}meta`, { type: 'json' });
      if (!meta) await store.setJSON(`${gp(cls, g)}meta`, { status: 'draft', createdAt: at });
      return json({ ok: true, at });
    }

    if (body.action === 'chat') {
      if (!validGroup(g)) return json({ ok: false, error: 'bad group' }, 400);
      const key = `${gp(cls, g)}chat`;
      const chat = (await store.get(key, { type: 'json' })) || [];
      const have = new Set(chat.map((m) => m.id));
      for (const m of Array.isArray(body.messages) ? body.messages.slice(0, 10) : []) {
        if (!m || typeof m.id !== 'string' || have.has(m.id) || typeof m.text !== 'string') continue;
        chat.push({
          id: m.id.slice(0, 40),
          role: m.role === 'ai' ? 'ai' : 'user',
          text: m.text.slice(0, 1500),
          by: m.by && typeof m.by === 'object' ? { g: String(m.by.g ?? '').slice(0, 10), no: Number(m.by.no) || 0, name: String(m.by.name || '').slice(0, 10) } : null,
          t: Number(m.t) || Date.now(),
        });
        have.add(m.id);
      }
      chat.sort((a, b) => a.t - b.t);
      const trimmed = chat.slice(-200);
      await store.setJSON(key, trimmed);
      const meta = await store.get(`${gp(cls, g)}meta`, { type: 'json' });
      if (!meta) await store.setJSON(`${gp(cls, g)}meta`, { status: 'draft', createdAt: Date.now() });
      return json({ ok: true, chat: trimmed });
    }

    if (body.action === 'presence') {
      if (!validGroup(g) || !QIDS.includes(body.qid)) return json({ ok: false, error: 'bad' }, 400);
      const key = `${gp(cls, g)}presence`;
      const now = Date.now();
      const cur = (await store.get(key, { type: 'json' })) || {};
      for (const q of Object.keys(cur)) if (now - (cur[q]?.t || 0) > 60000) delete cur[q];
      const b = body.by && typeof body.by === 'object' ? { g: String(body.by.g ?? '').slice(0, 10), no: Number(body.by.no) || 0, name: String(body.by.name || '').slice(0, 10) } : null;
      if (b) cur[body.qid] = { by: b, t: now };
      await store.setJSON(key, cur);
      return json({ ok: true });
    }

    if (body.action === 'submit') {
      if (!validGroup(g)) return json({ ok: false, error: 'bad group' }, 400);
      const key = `${gp(cls, g)}meta`;
      const meta = (await store.get(key, { type: 'json' })) || { createdAt: Date.now() };
      await store.setJSON(key, { ...meta, status: 'submitted', submittedAt: meta.submittedAt || Date.now() });
      return json({ ok: true });
    }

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

    // ── 선생님 기능(비밀번호): 반 옮기기, 모둠 이름 바꾸기 ──
    if (body.action === 'renameClass' || body.action === 'renameGroup') {
      if (String(body.password || '') !== PASSWORD()) return json({ ok: false, error: 'password' }, 403);
      const copyPrefix = async (fromPrefix, toPrefix, patch) => {
        const { blobs } = await store.list({ prefix: fromPrefix });
        for (const b of blobs) {
          const v = await store.get(b.key, { type: 'json' });
          const nv = patch ? patch(b.key.slice(fromPrefix.length), v) : v;
          await store.setJSON(toPrefix + b.key.slice(fromPrefix.length), nv);
        }
        await Promise.all(blobs.map((b) => store.delete(b.key)));
        return blobs.length;
      };
      if (body.action === 'renameClass') {
        const from = classKey(body.from);
        const to = classKey(body.to);
        if (from === to) return json({ ok: true, moved: 0 });
        const toCode = String(body.to || '').slice(0, 40);
        // 옮길 반에 이미 같은 모둠이 있으면 덮어쓰지 않도록 막음
        const [src, dst] = await Promise.all([store.list({ prefix: `G/${from}/` }), store.list({ prefix: `G/${to}/` })]);
        const groupsOf = (list) => new Set(list.blobs.map((b) => b.key.split('/')[2]));
        const clash = [...groupsOf(src)].filter((g) => groupsOf(dst).has(g));
        if (clash.length) return json({ ok: false, error: 'exists', groups: clash.map((g) => `${dec(g)}모둠`) }, 409);
        await copyPrefix(`G/${from}/`, `G/${to}/`);
        let moved = groupsOf(src).size; // 옮긴 모둠 보고서 수
        // 예전 방식 보고서도 함께 옮김
        const legacy = await store.list({ prefix: `${from}/` });
        for (const b of legacy.blobs.filter((x) => x.key.split('/').length === 2)) {
          const v = await store.get(b.key, { type: 'json' });
          if (v) await store.setJSON(`${to}/${b.key.split('/')[1]}`, { ...v, classCode: toCode });
          await store.delete(b.key);
          moved++;
        }
        return json({ ok: true, moved });
      }
      const cls = classKey(body.classCode);
      const from = groupKey(body.from);
      const to = groupKey(body.to);
      if (!validGroup(from) || !validGroup(to)) return json({ ok: false, error: 'bad group' }, 400);
      if (from === to) return json({ ok: true });
      const exists = await store.list({ prefix: gp(cls, to) });
      if (exists.blobs.length) return json({ ok: false, error: 'exists', groups: [`${to}모둠`] }, 409);
      await copyPrefix(gp(cls, from), gp(cls, to), (rest, v) => (rest === 's/group' && v?.value ? { ...v, value: { ...v.value, name: `${to}모둠` } } : v));
      return json({ ok: true, id: `g${encodeURIComponent(to)}` });
    }

    if (body.action === 'delete') {
      if (String(body.password || '') !== PASSWORD()) return json({ ok: false, error: 'password' }, 403);
      const ids = Array.isArray(body.ids) ? body.ids.slice(0, 1) : []; // 한 번에 한 개만
      const images = imagesStore();
      for (const id of ids) {
        let dg = null;
        if (/^g/.test(String(id))) { try { dg = groupKey(decodeURIComponent(String(id).slice(1))); } catch { dg = null; } }
        if (dg && validGroup(dg)) {
          const prefix = gp(cls, dg);
          const r = await assemble(store, cls, dg);
          await Promise.all(imageKeys(r?.answers).map((k) => images.delete(k)));
          const { blobs } = await store.list({ prefix });
          await Promise.all(blobs.map((b) => store.delete(b.key)));
        } else if (validId(id)) {
          const r = await store.get(`${cls}/${id}`, { type: 'json' });
          await Promise.all(imageKeys(r?.answers).map((k) => images.delete(k)));
          await store.delete(`${cls}/${id}`);
        }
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
