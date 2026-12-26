# Nikon Cloud Res

尼康色彩方案灵感库的全量数据快照(创摄者 × 书单 × 方案详情 × 图片),支持中国站与国际站 × 多语言。App 只需读本仓库(jsDelivr CDN),不依赖任何尼康接口。

## 数据来源

站点前端改版后(2026-10),数据由三个匿名接口提供,爬虫全量拉取并落地:

| 数据 | 接口 | 说明 |
|---|---|---|
| 创摄者 | `GET api.user.ir.imagingcloud.nikon.com{,.cn}/info/creator` | `Accept-Language` 选语言;含头像 URL 与方案 path |
| 书单 | `POST api.user.cwp.imagingcloud.nikon.com{,.cn}/bff/recipe/release` | body `{ ownerUserId:"nikon", bookId:"", sortType:0, lang_code, country }`、header `access_token: null`;空 bookId 返回该语言默认书 |
| 方案详情 | `POST api.user.cwp.imagingcloud.nikon.com{,.cn}/bff/recipe/release/detail` | body `{ recipeId, language, country, sortType:"0", isPagination:"false", isQueryLang:"false" }`;两站返回同一种结构;不能带 `access_token: null` 头 |

**图片**(封面/头像/详情缩略图)是带过期签名的临时 URL(签名过期即失效,这就是直连尼康接口图片不稳定的原因),爬虫当场下载字节,按内容 sha256 存储,跨语言/跨站同图自动去重为一份。

**方案 id 与"按语言分书"**:release 服务端按语言分书,每种语言一本书、一套独立资源 id(跨语言 id 零重叠)。13 组(中国站简中 + 国际站 12 语言)各 144 个方案,书内 id 与创摄者文件、详情文件一一对应,客户端按 id 关联即可。

说明:

- **CN 站只输出简中**:其接口仅接受 `zh-cn`,其余语言返回空;完整多语言数据统一从国际站获取
- 头像/封面不入仓库原图域名的引用:JSON 里所有图片字段都是本仓库图片的完整 CDN 网址
- 图片下载带跨 CDN 主机回退(`.cn` ↔ `.com` 同路径对象互备)与体积护栏(单张 2MB / 总量 800MB)

## 输出

```
assets/
  creators_{站点}_{语言}.json        # 创摄者数组
  book_{站点}_{语言}.json            # 书单(默认书)
  details/{站点}/{语言}/{方案id}.json # 方案详情(国际站结构:参数/文案/创作者/上一个下一个)
  recipes.json                       # 方案映射表(共用参数 + 各站点各语言的 id)
  img/<hash前2位>/<sha256>.<ext>     # 图片本体(内容哈希命名)
  img/manifest.json                  # 图片下载清单(增量用,含 sha256 与像素宽高)
```

语言代码:`zh`(简中)、`zh_tw`(繁中)、`en`、`ja`、`ko`、`de`、`fr`、`es`、`it`、`nl`、`tr`、`ru`。站点:`cn`(中国站)、`intl`(国际站)。

另有兼容文件 `assets/creators_zh.json`——与 `creators_cn_zh.json` 内容完全相同,早期内测用户在用此 URL,保持同步更新。

### 图片引用规则

所有图片字段(创摄者的 `avatar`、书单的 `cover`、详情内的 `thumbnail`)都是**完整 CDN 网址**,可直接下载,不会过期。已安装的 App 直接把 `avatar` 当网址用,不能改成相对路径。

### JSON 结构

创摄者文件(顶层数组):

```json
[
  {
    "name": "创作者名称",
    "position": "职业",
    "bio": "简介",
    "avatar": "https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/img/01/0123….png",
    "recipes": [
      { "name": "色彩方案原始名称(含 by)", "displayName": "无 by 展示名称", "id": "方案id", "detailUrl": "/recipe/release/detail/?id=xxx" }
    ]
  }
]
```

书单文件(顶层对象):

```json
{
  "bookId": "该语言书的 id",
  "label": "书名(如 创意色彩灵感库 / Imaging Recipes)",
  "isNew": true,
  "recipes": [
    {
      "name": "色彩方案原始名称(含 by)",
      "displayName": "无 by 展示名称",
      "creator": "权威创作者名称(官方预设为 Nikon)",
      "id": "方案 id",
      "cover": "https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/img/ab/c3ab….jpg",
      "coverWidth": 1620,
      "coverHeight": 1080,
      "detailUrl": "/recipe/release/detail/?id=xxx",
      "publicDate": "2026-10-14T09:54:49+08:00",
      "isNew": true
    }
  ]
}
```

- `name` 保留尼康原始名称（含 `by ...`），用于防同名撞车（如 `Blue Hour by Rafaelle` 与 `Blue Hour by Luna`）、提交尼康云收藏以及旧版客户端兼容；界面展示直接读 `displayName`（已剥离 `by ...` 后缀）与 `creator`（权威创作者名，按当前语言本地化）。
- `coverWidth` / `coverHeight`:封面图片实际显示像素宽高(整型,JPEG 已按 EXIF Orientation 5–8 对调),供客户端首帧占位锁高;`cover` 为 `null` 或 `NIKON_SKIP_IMAGES=1` 时为 `null`。个别方案在不同站点裁切尺寸不同(如中国站与国际站),因此仅放在 `book_{站点}_{语言}.json`,不写入跨站归并的 `recipes.json`。

方案详情(顶层对象,**两站统一用国际站接口的结构**):

```json
{
  "recipe": {
    "id": "方案 id",
    "name": "色彩方案原始名称(含 by)",
    "displayName": "无 by 展示名称",
    "creator": "权威创作者名称",
    "recipe_detail": "创作者的说明(分语言)",
    "camera": "NIKON Z 8",
    "lens": "NIKKOR Z …",
    "focal_length": "135mm",
    "public_date": "2025-02-19T04:00:34+00:00",
    "thumbnail": "https://cdn.jsdelivr.net/gh/…/img/f1/f111….jpg",
    "image_composition_settings": {
      "picture_controll_information": {
        "pictureControlName": "相机内显示名",
        "baseName": "FLEXIBLE COLOR",
        "fc_picture_controll_settings": [
          { "id": "…", "phys": "contrast", "param": "+34", "value": "" }
        ]
      },
      "whiteBalance": { "phys": "whiteBalance", "param": "", "value": "4" }
    },
    "shooting_settings": {
      "exposure": { "aperture": { "phys": "aperture", "param": "f/7.1", "value": "" } }
    }
  },
  "creator": { "creator": [{ "id": "…", "name": "…", "position": "…", "profile": "…", "thumbnail": "…" }] },
  "previous_recipe": { "id": "上一个方案 id" },
  "next_recipe": { "id": "下一个方案 id" }
}
```

读取要点:

- 参数名在 `phys`,数值在 `param` 或 `value`(`param` 为空时看 `value`;`param` 有值时 `value` 是单位)
- 调色参数一般在 `fc_picture_controll_settings`;非 FLEXIBLE COLOR 的方案在 `picture_controll_settings`
- `gamma` 表示该项没有数值(接口不提供曲线内容);`-`、`---` 表示未设置
- 与接口原样返回相比,去掉了 `authority`、`cameras`、`isNew`、`creator[].recipes`、`creator[].is_new`,图片换成本仓库网址

方案映射表 `recipes.json`(顶层数组,一个方案一条):

```json
[
  {
    "name": "色彩方案原始名称(含 by)",
    "displayName": "无 by 展示名称",
    "creator": "英文权威创作者名称",
    "camera": "机型",
    "lens": "镜头",
    "focal_length": "焦距",
    "image_composition_settings": {},
    "shooting_settings": {},
    "ids": { "cn_zh": "方案 id", "intl_en": "方案 id", "intl_ja": "方案 id" }
  }
]
```

同一方案在各站点/语言只有 id 不同,参数一致;两组 settings 与详情里的结构相同,以国际站英文为准。`ids` 的键与 `book_{键}.json` 后缀对应:用当前站点语言的键取 id,再到书单取封面和上架日期、到详情取说明文案;切换地区时用同一条记录换另一个键即可。新方案可能先在部分站点上架,此时 `ids` 只有已上架的键。同一站点内重名、各站调色参数不一致,或详情结构变得不认识时,爬虫直接报错。

`detailUrl` 是对应语言站点的相对路径,拼上站点域名可跳转尼康官网详情页(仅作外链用途)。

## CDN 访问

数据通过 jsDelivr 提供,`@main` 始终指向最新内容:

| 站点 | 语言 | URL |
|---|---|---|
| 中国站 | 简体中文 | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_cn_zh.json |
| 中国站 | 简体中文(旧版兼容) | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_zh.json |
| 国际站 | 简体中文 | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_intl_zh.json |
| 国际站 | 繁体中文 | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_intl_zh_tw.json |
| 国际站 | English | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_intl_en.json |
| 国际站 | 日本語 | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_intl_ja.json |
| 国际站 | 한국어 | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_intl_ko.json |
| 国际站 | Deutsch | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_intl_de.json |
| 国际站 | Français | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_intl_fr.json |
| 国际站 | Español | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_intl_es.json |
| 国际站 | Italiano | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_intl_it.json |
| 国际站 | Nederlands | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_intl_nl.json |
| 国际站 | Türkçe | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_intl_tr.json |
| 国际站 | Русский | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/creators_intl_ru.json |

### 灵感库书单

| 站点 | 语言 | URL |
|---|---|---|
| 中国站 | 简体中文 | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_cn_zh.json |
| 国际站 | 简体中文 | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_intl_zh.json |
| 国际站 | 繁体中文 | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_intl_zh_tw.json |
| 国际站 | English | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_intl_en.json |
| 国际站 | 日本語 | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_intl_ja.json |
| 国际站 | 한국어 | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_intl_ko.json |
| 国际站 | Deutsch | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_intl_de.json |
| 国际站 | Français | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_intl_fr.json |
| 国际站 | Español | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_intl_es.json |
| 国际站 | Italiano | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_intl_it.json |
| 国际站 | Nederlands | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_intl_nl.json |
| 国际站 | Türkçe | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_intl_tr.json |
| 国际站 | Русский | https://cdn.jsdelivr.net/gh/2kpurple/nikon-cloud-res@main/assets/book_intl_ru.json |

## 本地运行

```bash
node scrape-creators.js                 # 全量(数据 + 图片)
NIKON_SKIP_IMAGES=1 node scrape-creators.js   # 仅数据(图片字段输出 null)
```

抓取两站数据,更新 `assets/` 下的创摄者/书单/详情文件、图片库与兼容文件 `creators_zh.json`。输出为确定性 JSON(无变化时 diff 为空);图片按 manifest 增量跳过。

## 自动更新

通过 GitHub Actions 每天 18:00(北京时间)自动运行爬虫。任一文件有变化时,自动提交并创建 Release(附件仅含创摄者/书单汇总 JSON,详情快照与图片走 `@main` 分支);输出含 U+FFFD 乱码、图片下载失败、出现悬空图片引用、书单非空封面缺失正整数宽高或方案缺失合法 `displayName`/`creator` 时直接失败,防止脏数据入库。

也可在 GitHub → Actions → **Update Creators Data** → **Run workflow** 手动触发。
