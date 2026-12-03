/**
 * dsh-ai-trends-digest · core.js
 *
 * Zero-dependency digest engine:
 *   fetch feeds -> parse (RSS 2.0 / Atom / JSON Feed) -> window filter ->
 *   dedupe -> classify + score -> select with per-source and per-topic caps ->
 *   render Markdown/HTML -> write archive files.
 *
 * It never imports DSH packages, so it can be unit-tested with plain Node.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_FEEDS, RESEARCH_SOURCES } from './feeds.js';

const USER_AGENT = 'dsh-ai-trends-digest/1.0 (+https://github.com/deepseek-ai/deepseek-harness)';
const NOISE = /招聘|直播预告|活动预告|抽奖|优惠券|广告|赞助内容/;

export const DEFAULT_OPTIONS = {
  timezone: 'Asia/Shanghai',
  windowHours: 42,
  maxItems: 20,
  maxPerSource: 6,
  sourceCaps: { 哔哩哔哩: 3, 知乎热榜: 2, '中国政府网·政策': 3, '中新网·国内': 2, RobotOps: 2 },
  minScore: 4.5,
  topNewsCount: 3,
  topicFloors: { policy: 1, embodied: 3, industry: 2, research: 2 },
  policyWindowHours: 720,
  keepDays: 90,
  outputDir: '',
};

/* ------------------------------------------------------------------ */
/* Bilibili / Zhihu adapters (no official RSS)                         */
/* ------------------------------------------------------------------ */

const AI_WORDS =
  /(具身|机器人|人形|大模型|LLM|GPT|Claude|Gemini|DeepSeek|智能体|Agent|世界模型|VLA|多模态|算力|显卡|GPU|芯片|英伟达|OpenAI|Anthropic|通义|豆包|文心|开源模型|人工智能|AI)/i;

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

let biliCookie = '';

async function biliJson(url) {
  if (!biliCookie) {
    try {
      const home = await fetch('https://www.bilibili.com/', { headers: { 'User-Agent': BROWSER_UA } });
      const cookies = home.headers.getSetCookie ? home.headers.getSetCookie() : [];
      biliCookie = cookies.map((c) => c.split(';')[0]).join('; ');
    } catch {
      biliCookie = '';
    }
  }
  const res = await fetch(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Referer: 'https://search.bilibili.com/',
      ...(biliCookie ? { Cookie: biliCookie } : {}),
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.code !== 0) throw new Error(`bilibili code ${json.code}`);
  return json;
}

function unpackHtml(text) {
  return String(text || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

export async function fetchBilibili(feed) {
  const queries = feed.queries || ['具身智能', '人形机器人', '大模型'];
  const seen = new Set();
  const out = [];
  for (const query of queries) {
    const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(query)}&page=1&order=pubdate`;
    try {
      const json = await biliJson(url);
      for (const video of json.data?.result || []) {
        if (!video.bvid || seen.has(video.bvid)) continue;
        seen.add(video.bvid);
        const title = unpackHtml(video.title);
        if (/直播回放|切片|搬运|AI生成视频|合集|招聘|培训|租售|维修|欢迎加入|商务合作|招生|私信|加微信|进群|代理|加盟/.test(title)) continue;
        out.push({
          title,
          link: `https://www.bilibili.com/video/${video.bvid}`,
          summary: unpackHtml(video.description || video.desc || ''),
          date: video.pubdate ? new Date(video.pubdate * 1000) : null,
        });
      }
    } catch (error) {
      if (query === queries[0]) throw error;
    }
  }
  return out;
}

const POLICY_WORDS = /政策|规划|意见|通知|方案|办法|条例|细则|试点|标准|白皮书|行动计划|指导意见|管理办法|规定|草案|若干措施|实施细则|扶持|专项|揭榜|示范/;
const POLICY_DOC = /《[^》]{4,60}》/;

/** 判断一条内容是否是「AI / 具身相关」的国家政策文件。 */
export function isPolicy(item) {
  const title = String(item?.title || '');
  const body = title + ' ' + String(item?.summary || '');
  const looksPolicy = POLICY_DOC.test(title) || POLICY_WORDS.test(title);
  if (!looksPolicy) return false;
  return /(人工智能|具身|机器人|人形|大模型|智能体|算力|芯片|半导体|数据要素|数字经济|数字化|算法)/.test(body);
}

/** 抓取中国政府网「政策」栏目里与 AI / 具身相关的文件（静态列表页）。 */
export async function fetchGovPolicy(feed) {
  const url = feed.url || 'https://www.gov.cn/zhengce/';
  const html = await fetchText(url, { timeoutMs: 30000, retries: 2 });
  const out = [];
  const re = /<a[^>]+href="([^"]+)"[^>]*>([^<]{4,90})<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const href = m[1];
    if (!/\/content_\d+\.htm/.test(href)) continue;
    const title = m[2].replace(/\s+/g, ' ').trim();
    if (!POLICY_WORDS.test(title) && !POLICY_DOC.test(title)) continue;
    const link = href.startsWith('http') ? href : new URL(href, 'https://www.gov.cn/zhengce/').href;
    const mo = href.match(/\/(\d{4})(\d{2})\//);
    const date = mo ? new Date(Number(mo[1]), Number(mo[2]) - 1, 1) : new Date();
    const candidate = { title, link, summary: '', date };
    if (!isPolicy(candidate)) continue;
    out.push({ ...candidate, policy: true });
  }
  return out;
}

export async function fetchZhihu(feed) {
  const res = await fetch(feed.url || 'https://api.zhihu.com/topstory/hot-list?limit=50', {
    headers: { 'User-Agent': BROWSER_UA, Referer: 'https://www.zhihu.com/hot', Accept: 'application/json' },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const out = [];
  for (const entry of json.data || []) {
    const target = entry.target || {};
    const title = String(target.title || '').trim();
    if (!title || !AI_WORDS.test(title)) continue;
    out.push({
      title,
      link: String(target.url || '').replace('https://api.zhihu.com/questions/', 'https://www.zhihu.com/question/'),
      summary: `${String(target.excerpt || '').replace(/s+/g, ' ').slice(0, 160)} · ${target.answer_count || 0} 个回答`,
      date: target.created ? new Date(target.created * 1000) : null,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Network                                                             */
/* ------------------------------------------------------------------ */

export async function fetchText(url, { timeoutMs = 30000, retries = 2 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/atom+xml, application/json, text/xml;q=0.9, */*;q=0.8' },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'follow',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', mdash: '—', ndash: '–', hellip: '…',
};

export function decodeEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (match, name) => ENTITIES[name.toLowerCase()] ?? match);
}

export function htmlToText(html, max = 300) {
  // 有些源把 HTML 双重转义（&lt;p&gt;…），所以「解码 → 去标签」做两轮。
  const text = decodeEntities(
    decodeEntities(String(html || ''))
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([，。；：！？、）》】”’])/g, '$1')
    .replace(/([（《【“‘])\s+/g, '$1')
    .replace(/([，。；：！？、])\s+/g, '$1')
    .trim();
  return text.length > max ? `${text.slice(0, max).trim()}…` : text;
}

function pick(block, names) {
  for (const name of names) {
    const match = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
    if (match) return match[1];
  }
  return '';
}

function attr(block, tag, name) {
  const match = block.match(new RegExp(`<${tag}[^>]*?\\b${name}=["']([^"']+)["'][^>]*>`, 'i'));
  return match ? match[1] : '';
}

/* ------------------------------------------------------------------ */
/* Feed parsing                                                        */
/* ------------------------------------------------------------------ */

export function parseFeed(text, feed) {
  const raw = String(text || '').trim();
  if (!raw) return [];

  if (raw.startsWith('{')) {
    try {
      const doc = JSON.parse(raw);
      const items = Array.isArray(doc.items) ? doc.items : [];
      return items.map((item) => ({
        title: htmlToText(item.title || '', 200),
        link: item.url || item.external_url || item.id || '',
        summary: htmlToText(item.summary || item.content_text || item.content_html || '', 320),
        date: toDate(item.date_published || item.date_modified || ''),
        source: feed.name,
        lang: feed.lang,
        weight: feed.weight ?? 1,
      }));
    } catch {
      return [];
    }
  }

  const blocks = [
    ...(raw.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) || []),
    ...(raw.match(/<entry(?:\s[^>]*)?>[\s\S]*?<\/entry>/gi) || []),
  ];

  return blocks.map((block) => {
    const title = htmlToText(pick(block, ['title']), 220);
    let link = htmlToText(pick(block, ['link']), 500).trim();
    if (!link) {
      link = attr(block, 'link', 'href') || htmlToText(pick(block, ['guid', 'id']), 500).trim();
    }
    const summary = htmlToText(
      pick(block, ['description', 'summary', 'content:encoded', 'content']),
      320,
    );
    const date = toDate(
      pick(block, ['pubDate', 'published', 'updated', 'dc:date', 'date']).trim(),
    );
    return {
      title,
      link: decodeEntities(link).trim(),
      summary,
      date,
      source: feed.name,
      lang: feed.lang,
      weight: feed.weight ?? 1,
    };
  });
}

const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

export function toDate(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  const direct = new Date(raw);
  if (!Number.isNaN(direct.getTime())) return direct;

  // "Tue, 03 Nov 2026 08:00:00 GMT" (some feeds append a zone name new Date rejects)
  const rfc = raw.match(/^[A-Za-z]{3},\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (rfc) {
    const month = MONTHS[rfc[2].toLowerCase()];
    if (month !== undefined) {
      return new Date(Date.UTC(+rfc[3], month, +rfc[1], +rfc[4], +rfc[5], +(rfc[6] || 0)));
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Dedupe                                                              */
/* ------------------------------------------------------------------ */

export function normalizeLink(link) {
  try {
    const url = new URL(link);
    const params = new URLSearchParams(url.search);
    for (const key of [...params.keys()]) {
      if (/^(utm_|spm|from|share|ref|fbclid|gclid)/i.test(key)) params.delete(key);
    }
    const query = params.toString();
    return `${url.host.replace(/^www\./, '')}${url.pathname.replace(/\/+$/, '')}${query ? `?${query}` : ''}`.toLowerCase();
  } catch {
    return String(link || '').toLowerCase();
  }
}

function titleKey(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^\p{Script=Han}a-z0-9]+/gu, '');
}

function bigrams(text) {
  const chars = [...text];
  const grams = new Set();
  for (let i = 0; i < chars.length - 1; i += 1) grams.add(chars[i] + chars[i + 1]);
  return grams;
}

function similar(a, b) {
  if (!a || !b) return false;
  if (a.length > 8 && (a.includes(b) || b.includes(a))) return true;
  const setA = bigrams(a);
  const setB = bigrams(b);
  if (!setA.size || !setB.size) return a === b;
  let shared = 0;
  for (const gram of setA) if (setB.has(gram)) shared += 1;
  return shared / (setA.size + setB.size - shared) >= 0.62;
}

function entities(title) {
  const out = new Set();
  for (const m of String(title || '').matchAll(/[A-Za-z][A-Za-z0-9.+]{2,}/g)) out.add(m[0].toLowerCase());
  for (const m of String(title || '').matchAll(/\d+(?:\.\d+)?/g)) out.add(m[0]);
  return out;
}

function eventDup(a, b, df) {
  if (a === b) return true;
  const [x, y] = a.length <= b.length ? [a, b] : [b, a];
  if (x.length >= 10 && y.includes(x)) return true;
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return false;
  let shared = 0;
  let rare = 0;
  for (const gram of A) {
    if (!B.has(gram)) continue;
    shared += 1;
    if ((df?.get(gram) || 0) <= 6) rare += 1;
  }
  if (shared / (A.size + B.size - shared) >= 0.45) return true;
  const cjk = (str) => (String(str).match(/[一-龥]/g) || []).length;
  if (cjk(a) >= 8 && cjk(b) >= 8) return rare >= 3 && shared >= 4;
  return false;
}

function entityDup(a, b, edf) {
  const A = entities(a);
  const B = entities(b);
  let shared = 0;
  let rare = 0;
  for (const e of A) {
    if (!B.has(e)) continue;
    shared += 1;
    if ((edf?.get(e) || 0) <= 4) rare += 1;
  }
  return shared >= 3 && (rare >= 2 || shared >= 4);
}

function bigramDf(titles) {
  const df = new Map();
  for (const t of titles) for (const g of bigrams(t)) df.set(g, (df.get(g) || 0) + 1);
  return df;
}

function entityDf(titles) {
  const df = new Map();
  for (const t of titles) for (const e of entities(t)) df.set(e, (df.get(e) || 0) + 1);
  return df;
}

function shiftDateKey(key, days) {
  const d = new Date(`${key}T00:00:00+08:00`);
  d.setDate(d.getDate() + days);
  return dateKey(d, 'Asia/Shanghai');
}

function loadPreviousDay(outputDir, key) {
  try {
    const file = path.join(outputDir, 'data', `${key}.json`);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const secs = doc.sections || {};
    const sectionItems = Array.isArray(secs) ? secs.flatMap((s) => s.items || []) : Object.values(secs).flat();
    const items = [...(doc.topNews || []), ...sectionItems];
    return items.map((item) => ({ link: normalizeLink(item.link), key: titleKey(item.title), title: item.title })).filter((item) => item.key);
  } catch {
    return [];
  }
}

// 同一天内同一事件只留一条（调用方已按分数降序排好）
export function dedupe(items, { df = bigramDf(items.map((i) => titleKey(i.title))), edf = entityDf(items.map((i) => i.title)), previous = [] } = {}) {
  const kept = [];
  const links = new Set();
  const previousLinks = new Set(previous.map((p) => p.link).filter(Boolean));
  let sameDayDropped = 0;
  let crossDayDropped = 0;
  for (const item of items) {
    const key = titleKey(item.title);
    if (!key || key.length < 6) continue;
    const link = normalizeLink(item.link);
    if (link) {
      if (links.has(link)) { sameDayDropped += 1; continue; }
      if (previousLinks.has(link)) { crossDayDropped += 1; continue; }
    }
    if (previous.some((p) => eventDup(p.key, key, df) || entityDup(p.title || '', item.title, edf))) { crossDayDropped += 1; continue; }
    const dupOf = kept.find((k) => eventDup(titleKey(k.title), key, df) || entityDup(k.title, item.title, edf));
    if (dupOf) {
      sameDayDropped += 1;
      if (dupOf.source !== item.source) {
        dupOf.alsoSources = dupOf.alsoSources || [];
        if (!dupOf.alsoSources.includes(item.source)) dupOf.alsoSources.push(item.source);
      }
      continue;
    }
    if (link) links.add(link);
    kept.push(item);
  }
  kept.sameDayDropped = sameDayDropped;
  kept.crossDayDropped = crossDayDropped;
  return kept;
}

/* ------------------------------------------------------------------ */
/* Classification and scoring                                          */
/* ------------------------------------------------------------------ */

export const KEYWORDS = {
  embodied: [
    '具身', '机器人', '人形', '机械臂', '灵巧手', '运动控制', '世界模型', 'VLA', '遥操作',
    '四足', '足式', '双足', ' locomotion', 'humanoid', 'embodied', 'manipulation', 'sim2real', 'teleop',
  ],
  llm: [
    '大模型', '大语言模型', '语言模型', '智能体', 'agent', '推理', '多模态', '微调', '对齐',
    '预训练', '上下文', 'LLM', 'GPT', 'Claude', 'Gemini', 'Qwen', 'DeepSeek', 'MoE', 'RAG',
    '扩散模型', '生成式', 'Transformer', 'token', '权重',
  ],
  industry: [
    '融资', '估值', 'IPO', '上市', '收购', '并购', '量产', '营收', '毛利', '交付', '工厂',
    '政策', '监管', '补贴', '合作', '订单', '商业化', '轮融资', '亿美元', '亿元',
  ],
  research: [
    '论文', '开源', '数据集', '基准', 'benchmark', 'arXiv', '预印本', 'SOTA', '开放权重', '研究报告',
  ],
};

const INDUSTRY_TITLE = /融资|估值|IPO|上市|收购|并购|量产|营收|轮融资|亿美元|亿元|财报/;

function countHits(text, words) {
  const haystack = String(text || '').toLowerCase();
  let hits = 0;
  for (const word of words) if (haystack.includes(word.toLowerCase())) hits += 1;
  return hits;
}

export function classify(item) {
  const title = item.title || '';
  const body = item.summary || '';
  const titleHits = {
    embodied: countHits(title, KEYWORDS.embodied),
    llm: countHits(title, KEYWORDS.llm),
    industry: countHits(title, KEYWORDS.industry),
    research: countHits(title, KEYWORDS.research),
  };
  const bodyHits = countHits(body, [
    ...KEYWORDS.embodied, ...KEYWORDS.llm, ...KEYWORDS.industry, ...KEYWORDS.research,
  ]);

  let topic;
  if (item.policy) topic = 'policy';
  else if (RESEARCH_SOURCES.has(item.source) || titleHits.research > 0) topic = 'research';
  else if (INDUSTRY_TITLE.test(title) && titleHits.embodied === 0) topic = 'industry';
  else if (titleHits.embodied > 0 && titleHits.embodied >= titleHits.llm) topic = 'embodied';
  else if (titleHits.llm > 0) topic = 'llm';
  else if (titleHits.industry > 0) topic = 'industry';
  else topic = 'llm';

  return { topic, titleHits, bodyHits };
}

function recencyBonus(date, now) {
  const hours = (now - date) / 3_600_000;
  if (hours <= 6) return 2;
  if (hours <= 12) return 1.5;
  if (hours <= 24) return 1;
  return 0.5;
}

export function scoreItem(item, now = new Date()) {
  const titleHits = Math.min(
    9,
    item.titleHits.embodied + item.titleHits.llm + item.titleHits.industry + item.titleHits.research,
  );
  return (item.weight ?? 1) * 2 + titleHits * 3 + Math.min(item.bodyHits, 3) + recencyBonus(item.date, now) + (item.policy ? 2.5 : 0);
}

/* ------------------------------------------------------------------ */
/* Selection                                                           */
/* ------------------------------------------------------------------ */

export function selectItems(scored, options) {
  const floors = options.topicFloors || {};
  const perSource = new Map();
  const picked = [];

  const capFor = (source) => Number(options.sourceCaps?.[source] ?? options.maxPerSource);

  const take = (item) => {
    const used = perSource.get(item.source) || 0;
    if (used >= capFor(item.source)) return false;
    perSource.set(item.source, used + 1);
    picked.push(item);
    return true;
  };

  for (const [topic, min] of Object.entries(floors)) {
    if (picked.filter((item) => item.topic === topic).length >= min) continue;
    for (const item of scored) {
      if (item.topic !== topic || picked.includes(item)) continue;
      if (take(item) && picked.filter((entry) => entry.topic === topic).length >= min) break;
    }
  }

  for (const item of scored) {
    if (picked.length >= options.maxItems) break;
    if (picked.includes(item)) continue;
    take(item);
  }

  return picked;
}

export function pickTopNews(picked, count) {
  const sorted = [...picked].sort((a, b) => {
    const ca = (a.alsoSources?.length || 0) > 0 ? 1 : 0;
    const cb = (b.alsoSources?.length || 0) > 0 ? 1 : 0;
    return cb - ca || b.score - a.score;
  });
  const seen = new Set();
  const top = [];
  for (const item of sorted) {
    if (seen.has(item.source)) continue;
    seen.add(item.source);
    top.push(item);
    if (top.length >= count) break;
  }
  return top;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

const SECTIONS = [
  { key: 'policy', title: '政策与标准', emoji: '📜', desc: '国家文件 · 部委通知 · 标准与试点' },
  { key: 'embodied', title: '具身智能', emoji: '🤖', desc: '人形机器人 · VLA · 世界模型 · 运动控制' },
  { key: 'llm', title: '大模型与智能体', emoji: '🧠', desc: '基础模型 · 推理 · Agent · 多模态' },
  { key: 'industry', title: '产业与资本', emoji: '🏭', desc: '融资 · 量产 · 政策 · 商业化' },
  { key: 'research', title: '开源与论文', emoji: '📄', desc: '新论文 · 开源项目 · 数据集' },
];

function elapsed(date, now) {
  const hours = Math.max(0, Math.round((now - date) / 3_600_000));
  if (hours < 1) return '刚刚';
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

function mdEscape(text) {
  return String(text || '').replace(/([\[\]])/g, '\\$1');
}

function mdLink(item) {
  return `[${mdEscape(item.title)}](${item.link || '#'})`;
}

export function renderMarkdown(doc, now = new Date()) {
  const lines = [];
  lines.push(`# AI 趋势日报 · ${doc.date}`, '');
  lines.push(
    `> 具身智能 & 大模型 · ${doc.stats.sourcesOk}/${doc.stats.sourcesTotal} 个订阅源 · 时间窗内 ${doc.stats.freshCount} 条 · 精选 ${doc.stats.items} 条`,
    '',
  );

  lines.push('## 🔥 今日要闻', '');
  doc.topNews.forEach((item, index) => {
    lines.push(`**${index + 1}. ${mdLink(item)}**`, '');
    if (item.summary) lines.push(`　${item.summary}`, '');
    lines.push(`　<sub>${item.source} · ${elapsed(item.date, now)}</sub>`, '');
  });

  for (const section of SECTIONS) {
    const items = doc.sections[section.key] || [];
    if (!items.length) continue;
    lines.push(`## ${section.emoji} ${section.title}`, '', `<sub>${section.desc}</sub>`, '');
    for (const item of items) {
      lines.push(`- ${mdLink(item)} — ${item.source} · ${elapsed(item.date, now)}`);
      if (item.summary) lines.push(`  ${item.summary}`);
    }
    lines.push('');
  }

  const topicLine = SECTIONS.map((s) => `${s.title} ${doc.stats.byTopic[s.key] || 0}`).join(' · ');
  lines.push('## 📊 今日观察', '');
  lines.push(`- 结构：共 ${doc.stats.items} 条（含要闻 ${doc.topNews.length} 条）· ${topicLine}`);
  lines.push(`- 今日主线：**${doc.stats.mainTopic}** 占比最高（${doc.stats.mainCount} 条），本次抓取 ${doc.stats.sourcesOk}/${doc.stats.sourcesTotal} 个来源可用。`);
  if (doc.stats.hotWords.length) {
    lines.push(`- 标题热词：${doc.stats.hotWords.map(([word, count]) => `${word}×${count}`).join(' · ')}`);
  }
  if (doc.topNews.length) lines.push(`- 头条来源：${doc.topNews.map((item) => item.source).join(' / ')}。`);
  if (doc.stats.failed.length) lines.push(`- 抓取异常：${doc.stats.failed.join('、')}（不影响其余来源）。`);
  lines.push('', '---', `<sub>自动生成于 ${now.toLocaleString('zh-CN', { timeZone: doc.timezone })} · 关键词规则筛选，未接入人工编辑</sub>`);
  return lines.join('\n');
}

function esc(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderHtml(doc, now = new Date()) {
  const itemRow = (item) => `
      <div style="padding:14px 0;border-bottom:1px solid #ececec">
        <a href="${esc(item.link)}" style="color:#1a1a1a;text-decoration:none;font-weight:600;font-size:15px;line-height:1.5">${esc(item.title)}</a>
        <div style="color:#666;font-size:13px;line-height:1.65;margin-top:6px">${esc(item.summary)}</div>
        <div style="color:#999;font-size:12px;margin-top:6px">${esc(item.source)} · ${esc(elapsed(item.date, now))}</div>
      </div>`;

  const sections = SECTIONS.map((section) => {
    const items = doc.sections[section.key] || [];
    if (!items.length) return '';
    return `
    <h2 style="font-size:16px;color:#111;margin:28px 0 4px">${section.emoji} ${esc(section.title)}</h2>
    <div style="color:#999;font-size:12px;margin-bottom:8px">${esc(section.desc)}</div>
    ${items.map(itemRow).join('')}`;
  }).join('');

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI 趋势日报 · ${esc(doc.date)}</title></head>
<body style="margin:0;background:#f5f5f3;font-family:-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif">
  <div style="max-width:680px;margin:0 auto;padding:28px 22px;background:#fff">
    <div style="font-size:12px;letter-spacing:.12em;color:#999;text-transform:uppercase">AI Trends Daily</div>
    <h1 style="font-size:24px;color:#111;margin:6px 0 6px">AI 趋势日报 · ${esc(doc.date)}</h1>
    <div style="color:#666;font-size:13px;border-bottom:2px solid #111;padding-bottom:14px">
      具身智能 &amp; 大模型 · ${doc.stats.sourcesOk}/${doc.stats.sourcesTotal} 个订阅源 · 精选 ${doc.stats.items} 条
    </div>
    <h2 style="font-size:16px;color:#111;margin:26px 0 10px">🔥 今日要闻</h2>
    ${doc.topNews.map((item, index) => `
      <div style="padding:12px 0;border-bottom:1px solid #ececec">
        <div style="color:#c0392b;font-size:12px;font-weight:700">${index + 1}</div>
        <a href="${esc(item.link)}" style="color:#111;text-decoration:none;font-weight:600;font-size:16px;line-height:1.5">${esc(item.title)}</a>
        <div style="color:#666;font-size:13px;line-height:1.7;margin-top:6px">${esc(item.summary)}</div>
        <div style="color:#999;font-size:12px;margin-top:6px">${esc(item.source)} · ${esc(elapsed(item.date, now))}</div>
      </div>`).join('')}
    ${sections}
    <div style="margin-top:30px;padding-top:16px;border-top:1px solid #ddd;color:#666;font-size:13px;line-height:1.8">
      <div>结构：共 ${doc.stats.items} 条（含要闻 ${doc.topNews.length} 条）</div>
      <div>今日主线：${esc(doc.stats.mainTopic)}（${doc.stats.mainCount} 条）· 抓取 ${doc.stats.sourcesOk}/${doc.stats.sourcesTotal} 个来源可用</div>
      ${doc.stats.failed.length ? `<div>抓取异常：${esc(doc.stats.failed.join('、'))}</div>` : ''}
    </div>
    <div style="margin-top:18px;color:#aaa;font-size:11px">自动生成于 ${esc(now.toLocaleString('zh-CN', { timeZone: doc.timezone }))} · 关键词规则筛选，未接入人工编辑</div>
  </div>
</body></html>`;
}

// Strip source boilerplate (author / licensing / date lines) so mobile summaries read clean.
function cleanSummary(text) {
  return String(text || '')
    .replace(/^（本文作者[^）]*）\s*/, '')
    .replace(/^文\s*[|｜]\s*[^\s，。]{1,20}\s+/, '')
    .replace(/^(IT之家|钛媒体|爱范儿|量子位)\s*\d{1,2}\s*月\s*\d{1,2}\s*日消息[，,]\s*/, '')
    .replace(/\s+([，。；：！？、])/g, '$1')
    .trim();
}

export function renderMobileText(doc, now = new Date()) {
  const cut = (text, n) => {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    return value.length > n ? `${value.slice(0, n)}…` : value;
  };
  const lines = [`AI 趋势日报 ${doc.date}`, ''];
  lines.push(`${doc.stats.sourcesOk}/${doc.stats.sourcesTotal} 个源可用，时间窗 ${doc.stats.freshCount} 条，精选 ${doc.stats.items} 条`, '');

  lines.push('今日要闻', '');
  doc.topNews.forEach((item, i) => {
    lines.push(`${i + 1}. ${item.title}`);
    const summary = cut(cleanSummary(item.summary), 90);
    if (summary) lines.push(`   ${summary}`);
    lines.push(`   ${item.source}，${elapsed(item.date, now)}`);
    lines.push(`   ${item.link}`, '');
  });

  SECTIONS.forEach((section) => {
    const items = doc.sections[section.key] || [];
    const inTop = doc.topNews.filter((item) => item.topic === section.key).length;
    if (!items.length && !inTop) return;
    lines.push(`${section.title}（${items.length + inTop} 条）`, '');
    if (!items.length) {
      lines.push(`本期该领域 ${inTop} 条均已入选今日要闻`, '');
      return;
    }
    items.forEach((item) => {
      lines.push(item.title);
      const summary = cut(cleanSummary(item.summary), 80);
      if (summary) lines.push(`   ${summary}`);
      lines.push(`   ${item.source}，${elapsed(item.date, now)}`);
      lines.push(`   ${item.link}`, '');
    });
  });

  lines.push('今日观察', '');
  lines.push(`结构：共 ${doc.stats.items} 条（含要闻 ${doc.topNews.length} 条）`);
  lines.push(`今日主线：${doc.stats.mainTopic}（${doc.stats.mainCount} 条）`);
  lines.push(`抓取：${doc.stats.sourcesOk}/${doc.stats.sourcesTotal} 个来源可用${doc.stats.failed.length ? `，异常 ${doc.stats.failed.join('、')}` : ''}`);
  lines.push('', `自动生成于 ${now.toLocaleString('zh-CN', { timeZone: doc.timezone })}`);
  lines.push('关键词规则筛选，未接入人工编辑；请以原文为准。');
  return `${lines.join('\n')}\n`;
}

export function renderPhoneHtml(doc, now = new Date()) {
  const esc = (s) =>
    String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const cut = (text, n) => {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    return value.length > n ? `${value.slice(0, n)}…` : value;
  };
  const card = (it, tag) => `<a class="card" href="${esc(it.link)}" target="_blank" rel="noopener">
<div class="tag">${tag}</div>
<div class="t">${esc(it.title)}</div>
${cleanSummary(it.summary) ? `<div class="s">${esc(cut(cleanSummary(it.summary), 110))}</div>` : ''}
<div class="m">${esc(it.source)} · ${esc(elapsed(it.date, now))}</div>
<div class="go">打开原文 ↗</div>
</a>`;
  const tops = doc.topNews.map((it, i) => card(it, `要闻 ${i + 1}`)).join('\n');
  const secs = SECTIONS.map((section) => {
    const items = doc.sections[section.key] || [];
    const inTop = doc.topNews.filter((item) => item.topic === section.key).length;
    if (!items.length && !inTop) return '';
    const body = items.length
      ? items.map((it) => card(it, section.title)).join('\n')
      : `<p class="note">本期该领域 ${inTop} 条均已入选今日要闻。</p>`;
    return `<h2>${esc(section.title)}<span>${items.length + inTop} 条</span></h2>\n${body}`;
  })
    .filter(Boolean)
    .join('\n');
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>AI 趋势日报 · ${doc.date}</title>
<style>
:root{--bg:#f4f6fb;--card:#fff;--fg:#111827;--sub:#4b5563;--mut:#94a3b8;--line:#e5eaf3;--acc:#2563eb}
@media (prefers-color-scheme:dark){:root{--bg:#0a1120;--card:#121c30;--fg:#e9eef8;--sub:#aab5c8;--mut:#7b879b;--line:#22314c;--acc:#7aa2ff}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 -apple-system,"PingFang SC","Noto Sans SC","Segoe UI",sans-serif;-webkit-text-size-adjust:100%}
header{background:linear-gradient(135deg,#0b1220,#152a4a);color:#fff;padding:20px 18px 18px}
.kicker{font-size:11px;letter-spacing:.14em;color:#93a4c4}
h1{font-size:22px;margin:6px 0 4px}
.sub{font-size:13px;color:#b9c7e0}
main{padding:12px 12px 28px}
h2{font-size:16px;margin:22px 4px 8px;display:flex;align-items:baseline;gap:8px}
h2 span{font-size:12px;color:var(--mut);font-weight:400}
.card{display:block;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 14px 12px;margin:10px 0;text-decoration:none;color:inherit}
.tag{font-size:11px;color:var(--acc);font-weight:600;margin-bottom:4px}
.t{font-size:17px;font-weight:700;line-height:1.45}
.s{font-size:14px;color:var(--sub);margin-top:6px}
.m{font-size:12px;color:var(--mut);margin-top:8px}
.go{margin-top:8px;font-size:13px;color:var(--acc);font-weight:600}
.note{color:var(--mut);font-size:13px;margin:6px 4px 10px}
</style></head><body>
<header>
  <div class="kicker">EMBODIED AI &amp; LLM DAILY</div>
  <h1>AI 趋势日报 · ${doc.date}</h1>
  <div class="sub">${doc.stats.sourcesOk}/${doc.stats.sourcesTotal} 个源 · 时间窗 ${doc.stats.freshCount} 条 · 精选 ${doc.stats.items} 条</div>
</header>
<main>
<h2>今日要闻<span>TOP 3</span></h2>
${tops}
${secs}
<p class="note">点卡片即可打开原文；关键词规则筛选，未接入人工编辑。</p>
</main></body></html>`;
}

export function writeOutputs(doc, { markdown, html, mobileText, phoneHtml, outputDir, keepDays }) {
  fs.mkdirSync(path.join(outputDir, 'data'), { recursive: true });

  const mdPath = path.join(outputDir, `${doc.date}.md`);
  const htmlPath = path.join(outputDir, `${doc.date}.html`);
  const mobileTextPath = path.join(outputDir, `${doc.date}-mobile.txt`);
  const phoneHtmlPath = path.join(outputDir, `${doc.date}-phone.html`);
  const dataPath = path.join(outputDir, 'data', `${doc.date}.json`);
  fs.writeFileSync(mdPath, markdown);
  fs.writeFileSync(htmlPath, html);
  fs.writeFileSync(mobileTextPath, mobileText);
  fs.writeFileSync(phoneHtmlPath, phoneHtml);
  fs.writeFileSync(dataPath, JSON.stringify(doc, null, 2));
  fs.writeFileSync(path.join(outputDir, 'latest.md'), markdown);
  fs.writeFileSync(path.join(outputDir, 'latest.html'), html);
  fs.writeFileSync(path.join(outputDir, 'latest-mobile.txt'), mobileText);
  fs.writeFileSync(path.join(outputDir, 'latest-phone.html'), phoneHtml);

  const dates = fs
    .readdirSync(outputDir)
    .filter((file) => /^\d{4}-\d{2}-\d{2}\.md$/.test(file))
    .map((file) => file.replace(/\.md$/, ''))
    .sort()
    .reverse();

  const links = dates
    .map((date) => {
      const hasPhone = fs.existsSync(path.join(outputDir, `${date}-phone.html`));
      return `<li><a href="${date}.html">${date}</a>${hasPhone ? ` · <a href="${date}-phone.html">📱 手机版</a>` : ''}</li>`;
    })
    .join('\n');
  fs.writeFileSync(
    path.join(outputDir, 'index.html'),
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI 趋势日报归档</title></head>
<body style="font-family:-apple-system,'Segoe UI','PingFang SC',sans-serif;max-width:640px;margin:40px auto;padding:0 20px">
<h1 style="font-size:22px">AI 趋势日报 · 归档</h1><p><a href="latest.html">最新一期</a> · <a href="latest-phone.html">📱 手机版</a></p>
<ol style="line-height:2;font-size:15px">${links}</ol></body></html>`,
  );

  if (keepDays > 0) {
    const cutoff = Date.now() - keepDays * 86_400_000;
    for (const file of fs.readdirSync(outputDir)) {
      const match = file.match(/^(\d{4}-\d{2}-\d{2})(-mobile|-phone)?\.(md|html|txt)$/);
      if (match && new Date(`${match[1]}T00:00:00Z`).getTime() < cutoff) {
        fs.rmSync(path.join(outputDir, file), { force: true });
      }
    }
    const dataDir = path.join(outputDir, 'data');
    for (const file of fs.readdirSync(dataDir)) {
      const match = file.match(/^(\d{4}-\d{2}-\d{2})\.json$/);
      if (match && new Date(`${match[1]}T00:00:00Z`).getTime() < cutoff) {
        fs.rmSync(path.join(dataDir, file), { force: true });
      }
    }
  }

  return { mdPath, htmlPath, mobileTextPath, phoneHtmlPath, dataPath };
}

/* ------------------------------------------------------------------ */
/* Main pipeline                                                       */
/* ------------------------------------------------------------------ */

export function resolveOutputDir(options) {
  return options.outputDir || path.join(os.homedir(), '.dsh', 'ai-trends-digest');
}

export async function buildDigest({ feeds = DEFAULT_FEEDS, options = {}, logger = () => {} } = {}) {
  const now = new Date();
  const config = { ...DEFAULT_OPTIONS, ...options, topicFloors: { ...DEFAULT_OPTIONS.topicFloors, ...(options.topicFloors || {}) } };
  const enabled = feeds.filter((feed) => feed.enabled !== false);
  const outputDir = resolveOutputDir(config);

  logger(`开始抓取 ${enabled.length} 个订阅源…`);

  const results = await Promise.allSettled(
    enabled.map(async (feed) => {
      const started = Date.now();
      let parsed =
        feed.type === 'govpolicy'
          ? await fetchGovPolicy(feed)
          : feed.type === 'bilibili'
            ? await fetchBilibili(feed)
            : feed.type === 'zhihu'
              ? await fetchZhihu(feed)
              : parseFeed(await fetchText(feed.url, { timeoutMs: 30000, retries: 2 }), feed);
      if (feed.filter === 'policy') parsed = parsed.filter((it) => it.policy || isPolicy(it));
      parsed = parsed.map((it) => (feed.filter === 'policy' ? { policy: true, ...it } : it));
      logger(`✓ ${feed.name}：${parsed.length} 条（${Date.now() - started}ms）`);
      return {
        feed,
        items: parsed.map((item) => ({ source: feed.name, sourceWeight: Number(feed.weight ?? 1), feedWindowHours: Number(feed.windowHours) || 0, ...item })),
      };
    }),
  );

  const failed = [];
  const all = [];
  for (let i = 0; i < results.length; i += 1) {
    const result = results[i];
    const feed = enabled[i];
    if (result.status === 'rejected') {
      const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
      failed.push(feed.name);
      logger(`✗ ${feed.name}：${message}`);
      continue;
    }
    all.push(...result.value.items);
  }

  const policyCutoff = now.getTime() - (config.policyWindowHours || config.windowHours) * 3_600_000;
  const fresh = all.filter((item) => {
    if (!item.date) return false;
    const winH = item.feedWindowHours || (item.policy ? (config.policyWindowHours || config.windowHours) : config.windowHours);
    const cutoff = now.getTime() - winH * 3_600_000;
    return item.date.getTime() >= cutoff && item.date.getTime() <= now.getTime() + 3_600_000;
  });
  logger(`时间窗内 ${fresh.length} 条（共 ${all.length} 条，窗口 ${config.windowHours}h）`);

  const scoredAll = fresh
    .map((item) => ({ ...item, ...classify(item) }))
    .filter((item) => {
      if (NOISE.test(item.title)) return false;
      if (item.policy) return true;
      if (item.titleHits.embodied + item.titleHits.llm === 0 && item.bodyHits < 2) return false;
      return true;
    })
    .map((item) => ({ ...item, score: scoreItem(item, now) }))
    .filter((item) => item.score >= (item.policy ? config.minScore - 1.5 : config.minScore))
    .sort((a, b) => b.score - a.score);

  const dayKey = config.date || dateKey(now, config.timezone);
  const previous = config.crossDayDedupe === false ? [] : loadPreviousDay(outputDir, shiftDateKey(dayKey, -1));
  const scored = dedupe(scoredAll, { previous });
  if (scored.sameDayDropped || scored.crossDayDropped) {
    logger(`去重：同日合并 ${scored.sameDayDropped} 条，跨日移除 ${scored.crossDayDropped} 条`);
  }

  const picked = selectItems(scored, config);
  const topNews = pickTopNews(picked, config.topNewsCount);
  const starred = new Set(topNews.map((item) => item.link || item.title));
  const rest = picked.filter((item) => !starred.has(item.link || item.title));

  const byTopic = Object.fromEntries(SECTIONS.map((section) => [section.key, picked.filter((item) => item.topic === section.key).length]));
  const main = Object.entries(byTopic).sort((a, b) => b[1] - a[1])[0] || ['llm', 0];

  const wordCounts = new Map();
  for (const item of picked) {
    for (const word of ['机器人', '具身', '大模型', '智能体', '融资', '开源', '芯片']) {
      if (item.title.includes(word)) wordCounts.set(word, (wordCounts.get(word) || 0) + 1);
    }
  }
  const hotWords = [...wordCounts.entries()].filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]).slice(0, 5);

  const doc = {
    date: config.date || dateKey(now, config.timezone),
    timezone: config.timezone,
    topNews,
    sections: Object.fromEntries(SECTIONS.map((section) => [section.key, rest.filter((item) => item.topic === section.key)])),
    stats: {
      items: picked.length,
      freshCount: fresh.length,
      rawCount: all.length,
      sourcesTotal: enabled.length,
      sourcesOk: enabled.length - failed.length,
      failed,
      byTopic,
      mainTopic: SECTIONS.find((section) => section.key === main[0])?.title || '大模型与智能体',
      mainCount: main[1],
      hotWords,
    },
  };

  const markdown = renderMarkdown(doc, now);
  const html = renderHtml(doc, now);
  const mobileText = renderMobileText(doc, now);
  const phoneHtml = renderPhoneHtml(doc, now);
  const paths = writeOutputs(doc, { markdown, html, mobileText, phoneHtml, outputDir, keepDays: config.keepDays });
  logger(`生成完成：${picked.length} 条 / ${doc.stats.sourcesOk} 个源可用 → ${paths.mdPath}`);

  return { doc, markdown, html, mobileText, phoneHtml, paths, outputDir };
}

export function dateKey(date, timeZone = 'Asia/Shanghai') {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
