#!/usr/bin/env node
/**
 * Nikon 色彩方案数据爬虫(创摄者 × 灵感库书单 × 方案详情 × 图片,多站点 × 多语言)
 *
 * 站点前端 2026-10 改版后,数据全部由匿名接口提供(未登录无需鉴权):
 *
 * 1. 创摄者: GET https://api.user.ir.imagingcloud.nikon.com{,.cn}/info/creator
 *    Header: Accept-Language
 * 2. 书单: POST https://api.user.cwp.imagingcloud.nikon.com{,.cn}/bff/recipe/release
 *    Body: { ownerUserId: "nikon", bookId: "", sortType: 0, lang_code, country }
 *    Header: access_token: null;空 bookId 返回该语言默认书(中国站"创意色彩灵感库"等)
 * 3. 方案详情: POST https://api.user.cwp.imagingcloud.nikon.com{,.cn}/bff/recipe/release/detail
 *    Body: { recipeId, language, country, sortType: "0", isPagination: "false", isQueryLang: "false" }
 *    两站返回同一种结构;不能带 access_token: null 头(会 400/503)。
 *
 * 图片(封面/头像/详情缩略图)是 CloudFront 类带过期签名的临时 URL,必须当场下载字节。
 * 所有图片按内容 sha256 存储(跨语言/跨站的同图自动去重),JSON 里写完整 CDN 网址,
 * App 可直接下载,彻底脱离尼康域名。
 *
 * 输出: assets/
 *   creators_{站点}_{语言}.json        创摄者(avatar -> 本库图片网址, recipes[] 含 displayName)
 *   book_{站点}_{语言}.json            书单(recipes[] 含 displayName/creator/cover/coverWidth/coverHeight)
 *   details/{站点}/{语言}/{id}.json    方案详情(recipe 含 displayName/creator, 图片 URL 已重写为本库图片网址)
 *   recipes.json                       方案映射表(一个方案一条:displayName/creator + 共用参数 + 各站点各语言的 id)
 *   img/<hash前2位>/<sha256>.<ext>     图片本体
 *   img/manifest.json                  下载清单(源对象 -> hash/尺寸),支持增量跳过
 *
 * 环境变量: NIKON_SKIP_IMAGES=1 跳过图片下载(图片字段输出 null),用于无图网络下验证数据逻辑
 *
 * 用法: node scrape-creators.js
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const ASSETS_DIR = path.join(__dirname, 'assets');
const IMG_DIR = path.join(ASSETS_DIR, 'img');
const MANIFEST_FILE = path.join(IMG_DIR, 'manifest.json');
// 图片字段一律输出完整网址:已安装的 App 直接把它当网址下载,不能是相对路径
const CDN_BASE = 'https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/';

const SITES = [
  {
    key: 'cn',
    irHost: 'api.user.ir.imagingcloud.nikon.com.cn',
    cwpHost: 'api.user.cwp.imagingcloud.nikon.com.cn',
    country: 'CN',
    // CN 站接口仅 zh-cn 有数据,其余语言返回空
    langs: { zh: 'zh-cn' },
    // 兼容别名: 内测用户已在用旧 URL,保持同步更新
    aliases: { zh: 'creators_zh.json' },
  },
  {
    key: 'intl',
    irHost: 'api.user.ir.imagingcloud.nikon.com',
    cwpHost: 'api.user.cwp.imagingcloud.nikon.com',
    country: 'US',
    langs: {
      de: 'de', en: 'en', es: 'es', fr: 'fr', it: 'it', ja: 'ja',
      zh: 'zh-cn', zh_tw: 'zh-tw', ko: 'ko', nl: 'nl', tr: 'tr', ru: 'ru',
    },
  },
];

// 图片跨主机回退:.cn 与 .com 双 CDN 同路径对象,一侧不可达时试另一侧
const IMG_ALT_HOST = {
  'front.ir.imagingcloud.nikon.com.cn': 'front.ir.imagingcloud.nikon.com',
  'front.ir.imagingcloud.nikon.com': 'front.ir.imagingcloud.nikon.com.cn',
};

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
const CONCURRENCY = { api: 6, img: 4 };
const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 单张护栏:超过跳过(告警)
const MAX_TOTAL_IMAGE_BYTES = 800 * 1024 * 1024; // 总量护栏:超过中止
const SKIP_IMAGES = process.env.NIKON_SKIP_IMAGES === '1';

// --- 网络请求(攒齐原始字节后统一解码,避免多字节字符被包边界切碎) ---
function request(url, { method = 'GET', headers = {}, body = null, retries = 2 } = {}) {
  const attempt = (n) => new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers: { 'User-Agent': UA, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        contentType: (res.headers['content-type'] || '').split(';')[0],
        buf: Buffer.concat(chunks),
      }));
    });
    req.on('error', (e) => {
      if (n > 0) setTimeout(() => attempt(n - 1).then(resolve, reject), 2000);
      else reject(e);
    });
    req.setTimeout(60_000, () => req.destroy(new Error(`timeout for ${url}`)));
    if (body) req.end(JSON.stringify(body));
    else req.end();
  });
  return attempt(retries);
}

async function fetchJson(url, opts = {}) {
  const r = await request(url, opts);
  if (r.status !== 200) throw new Error(`HTTP ${r.status} for ${url}`);
  try {
    return JSON.parse(r.buf.toString('utf8'));
  } catch (e) {
    throw new Error(`invalid JSON from ${url}: ${e.message}`);
  }
}

// --- 限并发映射 ---
async function pooledMap(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

// --- 二进制图片头尺寸解析(零依赖):JPEG(含 EXIF 方向对调)/ PNG / WebP ---
function isPositiveInt(n) {
  return Number.isInteger(n) && n > 0;
}

function readExifOrientation(buf, start, end) {
  if (start + 14 > end) return null;
  if (buf.toString('ascii', start, start + 6) !== 'Exif\0\0') return null;
  const tiff = start + 6;
  const byteOrder = buf.toString('ascii', tiff, tiff + 2);
  if (byteOrder !== 'II' && byteOrder !== 'MM') return null;
  const le = byteOrder === 'II';
  const read16 = (off) => (le ? buf.readUInt16LE(off) : buf.readUInt16BE(off));
  const read32 = (off) => (le ? buf.readUInt32LE(off) : buf.readUInt32BE(off));
  if (read16(tiff + 2) !== 0x002a) return null;
  const ifd0 = tiff + read32(tiff + 4);
  if (ifd0 < tiff || ifd0 + 2 > end) return null;
  const count = read16(ifd0);
  for (let i = 0; i < count; i++) {
    const entry = ifd0 + 2 + i * 12;
    if (entry + 12 > end) break;
    if (read16(entry) === 0x0112) {
      const type = read16(entry + 2);
      const valueCount = read32(entry + 4);
      if (type === 3 && valueCount >= 1) return read16(entry + 8);
      return null;
    }
  }
  return null;
}

function parseJpegSize(buf) {
  let offset = 2;
  let width = null;
  let height = null;
  let orientation = null;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) return null;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > buf.length) break;
    const len = buf.readUInt16BE(offset);
    if (len < 2 || offset + len > buf.length) break;
    const segStart = offset + 2;
    const segEnd = offset + len;
    if (marker === 0xe1 && orientation === null) {
      orientation = readExifOrientation(buf, segStart, segEnd);
    } else if ((marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && width === null && len >= 7) {
      height = buf.readUInt16BE(segStart + 1);
      width = buf.readUInt16BE(segStart + 3);
    }
    if (width !== null && height !== null && orientation !== null) break;
    offset = segEnd;
  }
  if (!isPositiveInt(width) || !isPositiveInt(height)) return null;
  return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height };
}

function parseWebpSize(buf) {
  if (buf.length < 16) return null;
  const chunk = buf.toString('ascii', 12, 16);
  let width = null;
  let height = null;
  if (chunk === 'VP8 ' && buf.length >= 30) {
    // 关键帧标志位为 0,起始码 9d 01 2a
    if ((buf[20] & 0x01) !== 0 || buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    width = buf.readUInt16LE(26) & 0x3fff;
    height = buf.readUInt16LE(28) & 0x3fff;
  } else if (chunk === 'VP8L' && buf.length >= 25) {
    if (buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    width = (bits & 0x3fff) + 1;
    height = ((bits >>> 14) & 0x3fff) + 1;
  } else if (chunk === 'VP8X' && buf.length >= 30) {
    width = 1 + buf.readUIntLE(24, 3);
    height = 1 + buf.readUIntLE(27, 3);
  }
  return isPositiveInt(width) && isPositiveInt(height) ? { width, height } : null;
}

function parseImageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return parseJpegSize(buf);
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a &&
    buf.toString('ascii', 12, 16) === 'IHDR'
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return isPositiveInt(width) && isPositiveInt(height) ? { width, height } : null;
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return parseWebpSize(buf);
  }
  return null;
}

// --- 图片库:内容哈希存储 + manifest 增量 ---
const imageStore = {
  manifest: new Map(), // 源对象key(host+path) -> { hash, ext, bytes, width, height } | { skipped: 'oversize', bytes }
  knownHashes: new Set(), // 已落盘的内容 hash(O(1) 去重判断;Map.values() 是迭代器,不能直接 some)
  dimsByHash: new Map(), // hash -> { width, height },避免同图重复读文件头
  newCount: 0,
  skipCount: 0,
  hitCount: 0,
  failures: [],
  totalBytes: 0,

  load() {
    fs.mkdirSync(IMG_DIR, { recursive: true });
    if (fs.existsSync(MANIFEST_FILE)) {
      const m = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
      for (const [k, v] of Object.entries(m)) this.manifest.set(k, v);
    }
    for (const v of this.manifest.values()) {
      if (v.hash && !this.knownHashes.has(v.hash)) { this.knownHashes.add(v.hash); this.totalBytes += v.bytes; }
      if (!SKIP_IMAGES && v.hash && this.fileExists(v)) {
        this.ensureDimensions(v);
      }
    }
  },

  save() {
    const sorted = {};
    for (const k of [...this.manifest.keys()].sort()) sorted[k] = this.manifest.get(k);
    fs.mkdirSync(IMG_DIR, { recursive: true });
    fs.writeFileSync(MANIFEST_FILE, JSON.stringify(sorted, null, 2) + '\n', 'utf-8');
  },

  key(url) {
    const u = new URL(url);
    return u.host + u.pathname; // 签名参数不参与 key(同一对象每次签名不同)
  },

  ref(entry) {
    return entry && entry.hash ? `img/${entry.hash.slice(0, 2)}/${entry.hash}${entry.ext}` : null;
  },

  fileExists(entry) {
    const ref = this.ref(entry);
    return ref && fs.existsSync(path.join(ASSETS_DIR, ref));
  },

  hasValidDimensions(entry) {
    return !!(entry && isPositiveInt(entry.width) && isPositiveInt(entry.height));
  },

  ensureDimensions(entry) {
    if (!entry || !entry.hash) return null;
    if (this.hasValidDimensions(entry)) {
      const dims = { width: entry.width, height: entry.height };
      this.dimsByHash.set(entry.hash, dims);
      return dims;
    }
    let dims = this.dimsByHash.get(entry.hash);
    if (!dims) {
      const ref = this.ref(entry);
      if (!ref) return null;
      const file = path.join(ASSETS_DIR, ref);
      if (!fs.existsSync(file)) return null;
      dims = parseImageSize(fs.readFileSync(file));
      if (!dims) throw new Error(`无法解析图片尺寸: ${ref}`);
      this.dimsByHash.set(entry.hash, dims);
    }
    entry.width = dims.width;
    entry.height = dims.height;
    return dims;
  },

  dimensionsForUrl(url) {
    if (!url || SKIP_IMAGES) return null;
    const entry = this.manifest.get(this.key(url));
    if (!entry || entry.skipped) return null;
    return this.hasValidDimensions(entry) ? { width: entry.width, height: entry.height } : null;
  },

  extOf(contentType, url) {
    if (contentType === 'image/jpeg') return '.jpg';
    if (contentType === 'image/png') return '.png';
    if (contentType === 'image/webp') return '.webp';
    const m = url.split('?')[0].match(/\.(jpe?g|png|webp)$/i);
    return m ? '.' + m[1].toLowerCase().replace('jpeg', 'jpg') : '.jpg';
  },

  // 下载(或复用)一个图片对象,返回 manifest 条目;失败抛错
  async fetchEntry(url) {
    const key = this.key(url);
    const cached = this.manifest.get(key);
    if (cached && (cached.skipped || this.fileExists(cached))) {
      if (!cached.skipped) this.ensureDimensions(cached);
      this.hitCount++;
      return cached.skipped ? null : cached;
    }

    let res = null;
    let lastErr = null;
    for (const u of this.candidateUrls(url)) {
      try {
        const r = await request(u, { retries: 1 });
        if (r.status === 200 && r.buf.length > 0) { res = r; break; }
        lastErr = new Error(`HTTP ${r.status}`);
      } catch (e) { lastErr = e; }
    }
    if (!res) throw new Error(`download failed ${url}: ${lastErr ? lastErr.message : 'no response'}`);

    if (res.buf.length > MAX_IMAGE_BYTES) {
      console.warn(`     WARN 单图超 ${MAX_IMAGE_BYTES}B 跳过: ${this.key(url)} (${res.buf.length}B)`);
      this.manifest.set(key, { skipped: 'oversize', bytes: res.buf.length });
      this.skipCount++;
      return null;
    }

    const hash = crypto.createHash('sha256').update(res.buf).digest('hex');
    const dims = this.dimsByHash.get(hash) || parseImageSize(res.buf);
    if (!dims) {
      throw new Error(`无法解析图片尺寸: ${this.key(url)}`);
    }
    const ext = this.extOf(res.contentType, url);
    const entry = { hash, ext, bytes: res.buf.length, width: dims.width, height: dims.height };
    this.dimsByHash.set(hash, dims);

    if (!this.knownHashes.has(hash)) {
      if (this.totalBytes + res.buf.length > MAX_TOTAL_IMAGE_BYTES) {
        throw new Error(`图片总量超过护栏 ${MAX_TOTAL_IMAGE_BYTES}B,中止(当前 ${this.totalBytes}B)`);
      }
      this.knownHashes.add(hash);
      this.totalBytes += res.buf.length;
      const file = path.join(IMG_DIR, hash.slice(0, 2), `${hash}${ext}`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, res.buf);
      this.newCount++;
    }
    this.manifest.set(key, entry);
    return entry;
  },

  // 原始 URL 优先,失败候选加跨主机镜像
  candidateUrls(url) {
    const list = [url];
    const u = new URL(url);
    const alt = IMG_ALT_HOST[u.host];
    if (alt) list.push(`${u.protocol}//${alt}${u.pathname}${u.search}`);
    return list;
  },

  // 批量确保可用(并发受控),返回 url -> 本库图片网址(或 null)的 Map
  async ensureAll(urls) {
    const unique = [...new Set(urls)];
    const map = new Map();
    await pooledMap(unique, CONCURRENCY.img, async (url) => {
      if (SKIP_IMAGES) { map.set(url, null); return; }
      try {
        const entry = await this.fetchEntry(url);
        map.set(url, entry ? CDN_BASE + this.ref(entry) : null);
      } catch (e) {
        this.failures.push(`${url} -> ${e.message}`);
        map.set(url, null);
      }
    });
    return map;
  },
};

// --- JSON 内图片 URL 的收集与重写 ---
const IMG_URL_RE = /^https:\/\/front\.ir\.imagingcloud\.nikon\.com(\.cn)?\//;

function collectImageUrls(obj, out = []) {
  if (obj == null) return out;
  if (typeof obj === 'string') {
    if (IMG_URL_RE.test(obj)) out.push(obj);
  } else if (Array.isArray(obj)) {
    obj.forEach((v) => collectImageUrls(v, out));
  } else if (typeof obj === 'object') {
    for (const k in obj) collectImageUrls(obj[k], out);
  }
  return out;
}

function rewriteImageUrls(obj, urlMap) {
  if (obj == null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map((v) => rewriteImageUrls(v, urlMap));
  const out = {};
  for (const k in obj) {
    const v = obj[k];
    out[k] = typeof v === 'string' && IMG_URL_RE.test(v)
      ? urlMap.get(v)
      : rewriteImageUrls(v, urlMap);
  }
  return out;
}

// bio 统一处理: <br/> 转换行、去残余标签(接口目前返回纯文本,防御性保留)
function normalizeBio(s) {
  return (s || '').replace(/<br\/?>/gi, '\n').replace(/<[^>]+>/g, '') || null;
}

// 从尼康原始方案名（如 "Textured Documentary by MediaStorm"）提取不含 " by <Author>" 的展示名
function extractDisplayName(rawName) {
  const cleaned = (rawName || '').replace(/\s+/g, ' ').trim();
  const match = cleaned.match(/^(.+)\s+by\s+(.+)$/i);
  if (match) {
    const title = match[1].trim();
    const author = match[2].trim();
    if (title && author) return title;
  }
  return cleaned;
}

// 权威创作者名称解析：优先详情/创摄者清单中的作者全名（保留各语言本地化名），缺省时回退 " by " 后缀或 "Nikon"
function resolveCreatorName(detailCreatorName, fallbackCreatorName, rawName) {
  const primary = (detailCreatorName || '').trim();
  if (primary) return primary;
  const secondary = (fallbackCreatorName || '').trim();
  if (secondary) return secondary;
  const match = (rawName || '').replace(/\s+/g, ' ').trim().match(/^(.+)\s+by\s+(.+)$/i);
  if (match && match[2].trim()) return match[2].trim();
  return 'Nikon';
}

function recipeIdFromPath(p) {
  const id = (p || '').split('/').filter(Boolean).pop() || '';
  if (!/^[A-Z0-9]+$/.test(id)) {
    throw new Error(`无法从 path 解析 recipeId: "${p}"`);
  }
  return id;
}

// 调色参数列表:FLEXIBLE COLOR 在 fc_ 开头的字段,其余优化校准在另一个字段
function pictureParams(recipe) {
  const info = recipe.image_composition_settings?.picture_controll_information;
  return info?.fc_picture_controll_settings || info?.picture_controll_settings || [];
}

// --- 单站点单语言全量抓取 ---
async function scrapeSiteLang(site, lang, langCode) {
  const tag = `${site.key}/${lang}`;
  console.log(`\n----- ${tag} -----`);

  const creatorData = await fetchJson(`https://${site.irHost}/info/creator`, {
    headers: { 'Accept-Language': langCode },
  });
  if (!Array.isArray(creatorData.creators) || creatorData.creators.length === 0) {
    throw new Error(`creators ${tag}: 接口未返回创作者数据`);
  }

  const release = await fetchJson(`https://${site.cwpHost}/bff/recipe/release`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', access_token: 'null' },
    body: { ownerUserId: 'nikon', bookId: '', sortType: 0, lang_code: langCode, country: site.country },
  });
  const book = release.recipe_book && release.recipe_book[0];
  if (!book || !Array.isArray(release.recipe) || release.recipe.length === 0) {
    throw new Error(`book ${tag}: 接口未返回书单数据`);
  }

  // 详情:逐方案抓取,两站同一种结构
  const details = await pooledMap(release.recipe, CONCURRENCY.api, async ({ id }) => {
    const d = await fetchJson(`https://${site.cwpHost}/bff/recipe/release/detail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { recipeId: id, language: langCode, country: site.country, sortType: '0', isPagination: 'false', isQueryLang: 'false' },
    });
    if (d.recipe?.id !== id || !pictureParams(d.recipe).length || !d.recipe.shooting_settings) {
      throw new Error(`detail ${tag}: 方案 ${id} 的返回结构不认识`);
    }
    // 只留方案本身的内容;creator 的 recipes 与创摄者文件重复,is_new 会随时间自己变
    const creator = d.creator.creator.map(({ recipes, is_new, ...c }) => c);
    return { recipe: d.recipe, creator: { creator }, previous_recipe: d.previous_recipe, next_recipe: d.next_recipe };
  });
  const detailIds = new Set(details.map((d) => d.recipe.id));
  for (const r of creatorData.creators.flatMap((c) => c.recipes || [])) {
    const id = recipeIdFromPath(r.path);
    if (!detailIds.has(id)) throw new Error(`detail ${tag}: 缺少方案 ${id}`);
  }

  // 汇总本语言全部图片对象后统一下载(签名 URL 当场使用)
  const avatarUrls = creatorData.creators.map((c) => c.thumbnail).filter(Boolean);
  const coverUrls = release.recipe.map((r) => r.img && r.img.url).filter(Boolean);
  const detailImgUrls = details.flatMap((d) => collectImageUrls(d));
  const urlMap = await imageStore.ensureAll([...avatarUrls, ...coverUrls, ...detailImgUrls]);

  // 输出创摄者
  const creatorByRecipeId = new Map();
  const creatorsOut = creatorData.creators.map((c) => ({
    name: c.name || '',
    position: c.position || null,
    bio: normalizeBio(c.profile),
    avatar: urlMap.get(c.thumbnail) || null,
    recipes: (c.recipes || []).map((r) => {
      const id = recipeIdFromPath(r.path);
      const rawName = r.name || '';
      if (c.name && !creatorByRecipeId.has(id)) creatorByRecipeId.set(id, c.name);
      return {
        name: rawName,
        displayName: extractDisplayName(rawName),
        id,
        detailUrl: `/recipe/release/detail/?id=${id}`,
      };
    }),
  }));
  fs.writeFileSync(path.join(ASSETS_DIR, `creators_${site.key}_${lang}.json`), JSON.stringify(creatorsOut, null, 2) + '\n', 'utf-8');
  const alias = site.aliases?.[lang];
  if (alias) {
    fs.writeFileSync(path.join(ASSETS_DIR, alias), JSON.stringify(creatorsOut, null, 2) + '\n', 'utf-8');
  }

  // 建立 id -> 权威创作者名映射（详情优先，创摄者清单兜底），并补全详情内的 displayName / creator
  const detailCreatorById = new Map();
  const enrichedDetails = details.map((d) => {
    const rawName = d.recipe.name || '';
    const detailCreatorName = d.creator?.creator?.[0]?.name || '';
    const creatorName = resolveCreatorName(detailCreatorName, creatorByRecipeId.get(d.recipe.id), rawName);
    detailCreatorById.set(d.recipe.id, creatorName);
    return {
      ...d,
      recipe: {
        ...d.recipe,
        displayName: extractDisplayName(rawName),
        creator: creatorName,
      },
    };
  });

  // 输出书单
  const bookOut = {
    bookId: book.id,
    label: book.label || null,
    isNew: !!book.is_new,
    recipes: release.recipe.map((r) => {
      const coverUrl = r.img && r.img.url;
      const cover = (coverUrl && urlMap.get(coverUrl)) || null;
      const dims = cover ? imageStore.dimensionsForUrl(coverUrl) : null;
      const rawName = r.name || '';
      return {
        name: rawName,
        displayName: extractDisplayName(rawName),
        creator: resolveCreatorName(detailCreatorById.get(r.id), creatorByRecipeId.get(r.id), rawName),
        id: r.id,
        cover,
        coverWidth: dims ? dims.width : null,
        coverHeight: dims ? dims.height : null,
        detailUrl: `/recipe/release/detail/?id=${r.id}`,
        publicDate: r.public_date || null,
        isNew: !!r.is_new,
      };
    }),
  };
  fs.writeFileSync(path.join(ASSETS_DIR, `book_${site.key}_${lang}.json`), JSON.stringify(bookOut, null, 2) + '\n', 'utf-8');

  // 输出详情(图片 URL 全部重写)
  const detailDir = path.join(ASSETS_DIR, 'details', site.key, lang);
  fs.mkdirSync(detailDir, { recursive: true });
  for (const d of enrichedDetails) {
    fs.writeFileSync(path.join(detailDir, `${d.recipe.id}.json`), JSON.stringify(rewriteImageUrls(d, urlMap), null, 2) + '\n', 'utf-8');
  }

  const recipes = creatorsOut.reduce((n, c) => n + c.recipes.length, 0);
  console.log(`     创摄者 ${creatorsOut.length}/${recipes} 方案 | 书 "${bookOut.label}" ${bookOut.recipes.length} | 详情 ${enrichedDetails.length}`);
  return { creators: creatorsOut.length, recipes, details: enrichedDetails.length, rawDetails: enrichedDetails };
}

// --- 方案映射表:同一方案在各站点/语言只有 id 不同,按名称归并成一条 ---
// groups: [{ key: 'cn_zh', details: [...] }],key 与 book_{key}.json 后缀一致
function buildRecipeMap(groups) {
  const byName = new Map();
  // 共用内容以国际站英文为准,所以排在最前
  const ordered = [...groups].sort((a, b) => (b.key === 'intl_en') - (a.key === 'intl_en'));
  for (const { key, details } of ordered) {
    for (const entry of details) {
      const d = entry.recipe;
      const name = d.name.replace(/\s+/g, ' ').trim(); // 个别站点名称里有多余空格
      let r = byName.get(name);
      if (!r) {
        const detailCreatorName = d.creator || entry.creator?.creator?.[0]?.name || '';
        r = {
          name,
          displayName: extractDisplayName(name),
          creator: resolveCreatorName(detailCreatorName, '', name),
          camera: d.camera,
          lens: d.lens,
          focal_length: d.focal_length,
          image_composition_settings: d.image_composition_settings,
          shooting_settings: d.shooting_settings,
          ids: {},
        };
        byName.set(name, r);
      }
      if (r.ids[key]) throw new Error(`映射 ${key}: 方案重名 "${name}"`);
      try {
        assert.deepStrictEqual(pictureParams(d), pictureParams(r));
      } catch {
        throw new Error(`映射 ${key}: "${name}" 的参数与其他站点不一致,不能归并`);
      }
      r.ids[key] = d.id;
    }
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

// --- 终检:所有 JSON 里的 img/ 引用必须真实存在 ---
function validateRefs() {
  const missing = [];
  const walk = (p) => {
    if (fs.statSync(p).isDirectory()) { fs.readdirSync(p).forEach((f) => walk(path.join(p, f))); return; }
    if (!p.endsWith('.json')) return;
    collectRefs(JSON.parse(fs.readFileSync(p, 'utf8')), p);
  };
  const collectRefs = (obj, file) => {
    if (obj == null) return;
    if (typeof obj === 'string') {
      const ref = obj.startsWith(CDN_BASE) ? obj.slice(CDN_BASE.length) : obj;
      if (/^img\//.test(ref) && !fs.existsSync(path.join(ASSETS_DIR, ref))) missing.push(`${file}: ${obj}`);
    } else if (Array.isArray(obj)) obj.forEach((v) => collectRefs(v, file));
    else if (typeof obj === 'object') for (const k in obj) collectRefs(obj[k], file);
  };
  walk(ASSETS_DIR);
  return missing;
}

// --- 终检:所有书单非空封面必须具备正整数宽高 ---
function validateBookCoverDimensions() {
  const invalid = [];
  const bookFiles = fs.readdirSync(ASSETS_DIR).filter((f) => /^book_.*\.json$/.test(f)).sort();
  for (const file of bookFiles) {
    const book = JSON.parse(fs.readFileSync(path.join(ASSETS_DIR, file), 'utf8'));
    if (!Array.isArray(book.recipes)) {
      invalid.push(`${file}: 缺少 recipes 数组`);
      continue;
    }
    for (const r of book.recipes) {
      if (r.cover != null && r.cover !== '') {
        if (!isPositiveInt(r.coverWidth) || !isPositiveInt(r.coverHeight)) {
          invalid.push(`${file} -> ${r.id} (${r.name}): coverWidth=${r.coverWidth}, coverHeight=${r.coverHeight}`);
        }
      }
    }
  }
  return invalid;
}

// --- 终检:所有书单/详情/创摄者/映射表必须具备干净的 displayName 与非空 creator ---
function validateRecipeMetadata() {
  const invalid = [];
  const hasNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
  const hasBySuffix = (v) => /\s+by\s+\S/i.test(v || '');

  const bookFiles = fs.readdirSync(ASSETS_DIR).filter((f) => /^book_.*\.json$/.test(f)).sort();
  for (const file of bookFiles) {
    const book = JSON.parse(fs.readFileSync(path.join(ASSETS_DIR, file), 'utf8'));
    for (const r of book.recipes || []) {
      if (!hasNonEmptyString(r.displayName) || hasBySuffix(r.displayName)) {
        invalid.push(`${file} -> ${r.id}: invalid displayName=${JSON.stringify(r.displayName)}`);
      }
      if (!hasNonEmptyString(r.creator)) {
        invalid.push(`${file} -> ${r.id}: missing creator`);
      }
    }
  }

  const creatorFiles = fs.readdirSync(ASSETS_DIR).filter((f) => /^creators_.*\.json$/.test(f)).sort();
  for (const file of creatorFiles) {
    const creators = JSON.parse(fs.readFileSync(path.join(ASSETS_DIR, file), 'utf8'));
    for (const c of creators) {
      for (const r of c.recipes || []) {
        if (!hasNonEmptyString(r.displayName) || hasBySuffix(r.displayName)) {
          invalid.push(`${file} -> ${r.id}: invalid displayName=${JSON.stringify(r.displayName)}`);
        }
      }
    }
  }

  const detailsRoot = path.join(ASSETS_DIR, 'details');
  if (fs.existsSync(detailsRoot)) {
    const walkDetails = (p) => {
      if (fs.statSync(p).isDirectory()) { fs.readdirSync(p).forEach((f) => walkDetails(path.join(p, f))); return; }
      if (!p.endsWith('.json')) return;
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      const r = d.recipe || {};
      if (!hasNonEmptyString(r.displayName) || hasBySuffix(r.displayName)) {
        invalid.push(`${path.relative(ASSETS_DIR, p)}: invalid displayName=${JSON.stringify(r.displayName)}`);
      }
      if (!hasNonEmptyString(r.creator)) {
        invalid.push(`${path.relative(ASSETS_DIR, p)}: missing creator`);
      }
    };
    walkDetails(detailsRoot);
  }

  const recipesFile = path.join(ASSETS_DIR, 'recipes.json');
  if (fs.existsSync(recipesFile)) {
    const map = JSON.parse(fs.readFileSync(recipesFile, 'utf8'));
    for (const r of map) {
      if (!hasNonEmptyString(r.displayName) || hasBySuffix(r.displayName)) {
        invalid.push(`recipes.json -> ${r.name}: invalid displayName=${JSON.stringify(r.displayName)}`);
      }
      if (!hasNonEmptyString(r.creator)) {
        invalid.push(`recipes.json -> ${r.name}: missing creator`);
      }
    }
  }

  return invalid;
}

async function main() {
  imageStore.load();

  const summary = [];
  for (const site of SITES) {
    console.log(`\n========== 站点: ${site.key} ==========`);
    for (const [lang, langCode] of Object.entries(site.langs)) {
      summary.push({ tag: `${site.key}/${lang}`, ...(await scrapeSiteLang(site, lang, langCode)) });
    }
  }
  imageStore.save();

  const recipeMap = buildRecipeMap(summary.map((s) => ({ key: s.tag.replace('/', '_'), details: s.rawDetails })));
  fs.writeFileSync(path.join(ASSETS_DIR, 'recipes.json'), JSON.stringify(recipeMap, null, 2) + '\n', 'utf-8');

  console.log('\n========== 汇总 ==========');
  for (const s of summary) console.log(`  ${s.tag}: 创摄者 ${s.creators}, 方案 ${s.recipes}, 详情 ${s.details}`);
  const partial = recipeMap.filter((r) => Object.keys(r.ids).length < summary.length);
  console.log(`  映射表: ${recipeMap.length} 个方案, 其中 ${partial.length} 个未覆盖全部站点/语言`);
  partial.slice(0, 20).forEach((r) => console.log(`     ${r.name}: ${Object.keys(r.ids).join(', ')}`));
  console.log(`  图片: 新下载 ${imageStore.newCount}, 增量命中 ${imageStore.hitCount}, 超限跳过 ${imageStore.skipCount}, 失败 ${imageStore.failures.length}`);
  if (imageStore.failures.length) {
    console.log('  失败明细(前 20):');
    imageStore.failures.slice(0, 20).forEach((f) => console.log('    ', f));
  }
  console.log(`  图片总量: ${(imageStore.totalBytes / 1024 / 1024).toFixed(1)}MB`);

  if (!SKIP_IMAGES) {
    const missing = validateRefs();
    if (missing.length) {
      console.error(`\n校验失败: ${missing.length} 个悬空图片引用(前 20):`);
      missing.slice(0, 20).forEach((m) => console.error('  ', m));
      process.exit(1);
    }
    console.log('  引用校验: 全部 img/ 引用均存在 ✓');

    const badDims = validateBookCoverDimensions();
    if (badDims.length) {
      console.error(`\n校验失败: ${badDims.length} 条书单封面缺失合法宽高(前 20):`);
      badDims.slice(0, 20).forEach((m) => console.error('  ', m));
      process.exit(1);
    }
    console.log('  尺寸校验: 全部书单非空封面宽高均为正整数 ✓');
  }

  const badMeta = validateRecipeMetadata();
  if (badMeta.length) {
    console.error(`\n校验失败: ${badMeta.length} 条方案缺失合法 displayName/creator(前 20):`);
    badMeta.slice(0, 20).forEach((m) => console.error('  ', m));
    process.exit(1);
  }
  console.log('  元数据校验: 全部方案 displayName(无 by)与 creator 均完整 ✓');

  if (imageStore.failures.length && !SKIP_IMAGES) {
    console.error(`\n存在 ${imageStore.failures.length} 个图片下载失败,以失败退出`);
    process.exit(1);
  }
  console.log('\n全部站点处理完成');
}

if (require.main === module) {
  main().catch((err) => {
    console.error('ERROR:', err.message);
    process.exit(1);
  });
}

module.exports = {
  CDN_BASE,
  parseImageSize,
  extractDisplayName,
  resolveCreatorName,
  imageStore,
  validateRefs,
  validateBookCoverDimensions,
  validateRecipeMetadata,
};
