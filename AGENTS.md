# 像素艺术生成器

这份文档是项目的交接说明。任何人或任何 AI 模型在一台新机器上拿到这个目录，读完这份文档就应该能把服务跑起来，并接着往下做。

改动代码后请同步更新这份文档，尤其是"当前进度"、"已有结论"和"下一步"。

## 1. 目标

用 MiniMax 的 API 生成像素艺术素材（先是单张，之后是帧动画序列），并用一个 Agent 流程保证模型自身保证不了的东西：

- 真实的像素规格（例如真正的 32×64 像素网格）
- 色彩（固定的、有限的调色板）
- 透明背景
- 帧动画的帧间连续性

**核心思路**：模型的限制是已知前提，不是放弃的理由。模型做不到的事不去为难模型，而是在本地用后处理、规则检查、视觉评审和重试去兜底。

## 2. 当前进度

已完成并且实际跑通过：

- 文生图：选画面比例、填主体描述，拿到 MiniMax 的原图。
- 对话式修改：基于某个版本输入修改要求，得到新版本。
- 浏览器端即时像素化：在前端用 Canvas 按同比例目标尺寸即时计算像素图并支持本地下载；本地 `outputs/` 与云端 R2 均只保存原图，不存储派生像素图。
- 双后端同构架构：本地 `server.py`（Python 标准库 + 本地磁盘）与云端 `worker.js`（Cloudflare Worker + Static Assets + R2）实现完全一致的 API，前端 `web/` 零构建直接复用。
- 单页双视图 UI（Gemini 风格，支持日/夜间模式切换及中英文双语切换，首次访问默认英文与深色主题，切换后通过 `localStorage` 在当前浏览器记忆）：首页居中大圆角输入卡片 + 输入框下方胶囊样式的可选游戏素材关键字标签（共 22 项，支持中英文双语显示，覆盖角色/NPC/怪物/头像/图标/UI/武器/防具/道具/场景/建筑/自然/瓦片/特效/构图/视角/描边，多选切换，未选时仅保留基础扁平大色块提示词，不再写死 Q 版角色） + 编辑页左右分栏自适应视口高度；宽屏（`>= 1400px`）左侧常驻 360px 历史侧边栏，非宽屏（`< 1400px`）使用左上角折叠按钮下方的圆角悬浮历史抽屉，左下角并排放置主题切换与中英文切换按钮；手机端（`<= 640px`）采用单行紧凑工具栏（`+`、收起显示 `Size`/`尺寸` 的比例下拉、收起显示 `Model`/`模型` 的模型下拉、`↑`）、一行一个的参考图列表（含复选框、缩略图、文件名、移除按钮）以及默认折叠的可展开关键字标签区；支持自定义模型下拉、会话置顶/重命名/删除/Session info 弹窗、Version info 详情弹窗（支持 `↑/↓` 切换版本、Images/Prompt/Usage 分区预览）以及 DeepSeek 异步自动命名。
- 状态持久化（`outputs/state.json` + 浏览器 `sessionStorage` 标签页隔离）、按请求分目录存储、旧数据迁移、token 用量记录和显示。
- Git 仓库初始化与 Cloudflare Worker + R2 部署（线上地址 `https://pixel-art-gen.nuosferatu.workers.dev`）。

已写完但**尚未完整回归验证**：

- 生成时上传参考图、修改时携带多张参考图（含初始输入图复用与额外上传参考图落盘到 `<请求>/<id>/refs/`）的端到端实测。
- 线上 Cloudflare Worker 生产环境的完整生图 / 改图 / R2 持久化验证（需确保 Worker Secret `MINIMAX_API_KEY` 已配置）。

还没做：调色板量化、抠背景、规则检查、M4 视觉评审、Agent 循环、帧动画。见第 9 节。

## 3. 架构、本地调试与部署

本项目采用**前后端分离、双后端同构**架构：

- **前端（`web/`）**：原生 HTML / CSS / JS，无任何打包构建步骤；像素化算法在浏览器端基于原图即时计算。
- **本地后端（`server.py`）**：Python 标准库 `ThreadingHTTPServer` 托管 `web/` 并代理 MiniMax / DeepSeek API，数据读写本地 `outputs/` 目录。适合快速开发与本地调试。
- **云端后端（`worker.js` + `wrangler.jsonc`）**：单 Cloudflare Worker 全栈部署，通过 Workers Static Assets 托管 `web/`，Worker 处理 `/api/*` 与 `/outputs/*`，所有会话、原图、参考图与状态持久化至 Cloudflare R2 Bucket（`pixel-art-gen-outputs`，绑定名 `OUTPUTS`）。

### 3.1 本地 Python 调试（推荐快速开发）

- Python 3.9 或更高，**无需任何第三方依赖**即可启动（`Pillow` 已改为可选导入，仅在调用旧版服务端像素化工具函数时才需要）。
- 无 API key 时也可以直接 `python3 server.py` 启动做本地 UI 样式调试：页面不再显示顶部缺 key 警告横幅，历史记录浏览、像素化、弹窗、主题/语言切换等均正常展示，仅实际发起生图/改图会提示缺少 `MINIMAX_API_KEY`，DeepSeek 自动命名会静默跳过。

```bash
conda create -n pixel_art python=3.11
conda activate pixel_art
pip install Pillow
```

设置 API key（通过环境变量 `MINIMAX_API_KEY` 提供，推荐绑定到 conda 环境）：

```bash
conda env config vars set MINIMAX_API_KEY=你的key -n pixel_art
conda deactivate && conda activate pixel_art     # 重新激活后才生效
```

key 有两种，互不通用，任选其一：

| 种类 | 在哪里拿 | 扣什么 | 外观 |
|---|---|---|---|
| 普通 API key | 开放平台的"接口密钥" | 账户余额，需要先充值 | |
| M Plan 订阅 key | 订阅后在"套餐详情" | 套餐额度 | 以 `sk-cp-` 开头 |

国内站（`minimaxi.com`）和海外站的 key 也不通用。服务默认请求国内站 `https://api.minimax.cn/v1`，用海外 key 时需要设置环境变量 `MINIMAX_BASE_URL`（海外站的具体地址没有核实过，请查官方文档）。

**可选：DeepSeek 自动命名**。设置环境变量 `DEEPSEEK_API_KEY` 后，首次生成图像时前端会并行调用 `POST /api/summarize_title`（内部调用 DeepSeek `deepseek-chat`，默认 `https://api.deepseek.com`，可用 `DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL` 覆盖）对主体描述提炼简短标题并写入 `<请求>/meta.json`；未设置或调用失败时静默跳过，不影响生图。

```bash
conda env config vars set DEEPSEEK_API_KEY=你的key -n pixel_art
conda deactivate && conda activate pixel_art
```

启动本地服务：

```bash
conda activate pixel_art
python server.py            # 默认 8000 端口；python server.py 8080 可换端口
```

打开 `http://127.0.0.1:8000`。改了 `server.py` 要重启服务；只改 `web/` 下的文件刷新页面即可。

### 3.2 本地 Cloudflare Worker 仿真调试

需要 Node.js（已通过 `package.json` 安装 `wrangler ^4.0.0`）：

```bash
npm install
```

在项目根目录新建 `.dev.vars`（已被 `.gitignore` 忽略，不要提交）用于本地 Worker 环境变量：

```dotenv
MINIMAX_API_KEY=你的key
# 可选：
# DEEPSEEK_API_KEY=你的key
# MINIMAX_BASE_URL=https://api.minimax.cn/v1
```

启动 Wrangler 本地仿真环境（同时模拟 Static Assets 与本地 R2 Bucket，数据保存在 `.wrangler/`；首次启动或本地 R2 为空时会自动将本地 `outputs/` 里的历史会话、原图与状态同步进本地 R2，方便无 API key 时直接调试 UI）：

```bash
npm run dev                 # 若本地 R2 为空则先同步 outputs/，再启动 wrangler dev
npm run seed:local          # 手动将本地 outputs/ 全量重新同步到本地 Wrangler R2
```

### 3.3 云端部署（Cloudflare Workers + R2）

项目已配置好 `wrangler.jsonc`：

- Worker 名称：`pixel-art-gen`
- 入口文件：`worker.js`
- 静态资源：`./web`（binding: `ASSETS`）
- R2 存储桶：`pixel-art-gen-outputs`（binding: `OUTPUTS`）

首次部署或更换密钥时，通过 Wrangler 设置线上 Secrets：

```bash
npx wrangler login
npx wrangler secret put MINIMAX_API_KEY
# 可选：开启自动会话命名
npx wrangler secret put DEEPSEEK_API_KEY
```

部署到线上：

```bash
npm run deploy              # 等价于 wrangler deploy
```

线上访问地址：`https://pixel-art-gen.nuosferatu.workers.dev`。改完 `web/` 或 `worker.js` 后直接执行 `npm run deploy` 即可全量更新前后端。

### 3.4 验证 key 是否可用

不经过本项目的代码，直接问 MiniMax（只列模型，不消耗额度）：

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://api.minimax.cn/v1/models \
  -H "Authorization: Bearer $MINIMAX_API_KEY"
```

返回 `200` 表示 key 和区域都对。

### 3.5 遇到过的报错

| 报错 | 原因 | 处理 |
|---|---|---|
| HTTP 402，`insufficient balance (1008)` | 用的是普通 key，但账户没有余额 | 充值，或换成订阅 key |
| HTTP 401，`login fail ... (1004)` | key 无效 | 当时的实际原因是订阅 key 需要在控制台刷新一次，刷新后重新复制即可 |
| 启动时提示缺少 Pillow | 没装依赖 | `pip install Pillow` |

排查 401 时已经排除过的方向：key 复制不完整、区域不匹配（国内站和海外站都返回 401）。

## 4. 模型分工

| 用途 | 模型 | 接口 |
|---|---|---|
| 文生图 | `MiniMax-H3-Image` / `MiniMax-H3-Image-Highspeed` | `POST /v1/images/generations` |
| 图片修改、带参考图的生成 | `MiniMax-H3-Image` / `MiniMax-H3-Image-Highspeed` | `POST /v1/images/edits` |
| 视觉评审（未接入） | `MiniMax-M4` | 对话接口，支持图片输入，兼容 OpenAI 和 Anthropic 协议 |

早期考虑过 DeepSeek（让文本模型输出像素网格 JSON 再本地渲染），因为它没有图像生成接口，已放弃。

## 5. MiniMax API 要点

来自官方文档（2026-12 查阅）。文档索引：<https://platform.minimaxi.com/docs/llms.txt>，改接口相关代码前请重新核对。

- **输出尺寸**：`size` 传 `宽x高`，面积必须在 655,360 ~ 20,000,000 像素之间，宽高比在 1:3 ~ 3:1 之间。不满足直接返回 400，不会自动缩放。所以无法直接生成 16×16 这类小图。
- **不支持**：透明背景、局部蒙版编辑。
- **接口无状态**：图片编辑每次都要随请求带上参考图，1 ~ 16 张，可以是公网 URL、`mm_file://{file_id}` 或 base64 data URI。请求体总大小不超过 64 MiB。
- **Prompt 增强**：文生图默认开启，可用 `disable_prompt_enhanced: true` 关闭（关闭时必须指定尺寸，且模型只读取约前 4096 个 token）；图片编辑始终开启，关不掉。实际使用的提示词在响应的 `data[].revised_prompt` 里。
- **提示词长度**：最长 32000 字符。
- **返回形式**：`url`（24 小时有效）或 `b64_json`；PNG 用 `b64_json` 时总面积上限 2000 万像素。
- **用量**：响应里的 `usage` 报告本次请求的 token 数，计费也按它算。图片接口没有找到请求前预估 token 的办法。
- **接口不幂等**：不要自动重试，否则会重复生成并重复计费。
- **计费**：H3-Image 标准版，文本输入 15、图片输入 10、图片输出 25，单位元/百万 tokens。

本项目发出的文生图请求：

```json
{
  "model": "MiniMax-H3-Image",
  "prompt": "……",
  "size": "768x1536",
  "n": 1,
  "output_format": "png",
  "response_format": "b64_json",
  "disable_prompt_enhanced": true
}
```

图片编辑请求去掉 `disable_prompt_enhanced`，加上：

```json
"images": [{"image_url": "data:image/png;base64,……"}, {"image_url": "……"}]
```

响应（节选，`usage` 是一次真实的 768×1536 文生图的数值）：

```json
{
  "data": [{"b64_json": "……", "size": "768x1536", "revised_prompt": "……"}],
  "usage": {
    "generated_images": 1,
    "total_tokens": 4321,
    "input_tokens": 226,
    "output_tokens": 4095,
    "input_tokens_details": {"text_tokens": 226, "image_tokens": 0},
    "output_tokens_details": {"image_tokens": 4095}
  }
}
```

单张失败时 `data[]` 里对应项只有 `error`（含 `code` 和 `message`）。

## 6. 代码结构

```
server.py            本地服务：托管页面、转发 MiniMax/DeepSeek 请求、本地磁盘持久化历史
worker.js            Cloudflare Worker 后端：通过 Static Assets 托管页面，转发 MiniMax/DeepSeek 请求，用 R2 持久化历史与图片
wrangler.jsonc       Cloudflare Worker 配置（绑定 R2 Bucket `pixel-art-gen-outputs` 与 `./web` 静态资源）
package.json         安装 Wrangler CLI（`npm run dev` 本地仿真、`npm run seed:local` 同步本地数据到仿真 R2、`npm run deploy` 云端部署）
scripts/seed-local-r2.mjs  将本地 `outputs/` 同步到 Wrangler 本地仿真 R2（`.wrangler/state/v3`）的脚本
web/index.html       页面结构
web/app.js           页面逻辑（原生 JavaScript，无框架；在浏览器端基于原图即时 Canvas 像素化并支持本地下载）
web/style.css        样式（Gemini 风格日/夜间 Design Tokens 与响应式布局）
outputs/             本地运行时数据，见 6.3（Git 仅保留原图、参考图与元数据，忽略派生像素图）
.agents/skills/      项目内置 Agent Skills（含当前 UI 设计风格规范）
AGENTS.md            本文档
```

项目已托管为 Git 仓库，`.gitignore` 忽略了 `node_modules/`、`.wrangler/`、`.dev.vars`、`__pycache__/` 以及旧版派生像素图（`outputs/*/*/*x*.png`），保留 `outputs/` 下的原图、参考图与元数据。

**为什么不是纯静态页面**：浏览器读不到环境变量，key 也不应该出现在前端，所以由 `server.py`（本地）或 `worker.js`（Cloudflare Worker）托管页面并转发请求。

**语言约定**：页面文字和接口返回的错误信息用英文；代码注释、发给模型的提示词、本文档用中文。

### 6.1 后端主要部分（`server.py` 与 `worker.js` 对称实现）

| 名称 | 作用 |
|---|---|
| `SHAPE_OPTIONS` | 生成时可选的画面比例和对应的请求尺寸 |
| `TARGET_SIZES` | 像素图的目标尺寸列表（通过 `/api/config` 下发给前端计算） |
| `build_generate_prompt` / `build_edit_prompt` | 拼提示词。**调整提示词约束时需同步修改 `server.py` 和 `worker.js`** |
| `call_minimax` / `request_image` | 发 HTTP 请求，有参考图走编辑接口，没有走文生图接口；解析响应取出图片 |
| `summarize_session_title` | 调用 DeepSeek 对首次生图描述提炼简短会话标题 |
| `save_entry` | 只落盘原图 `original.png`（及编辑时的额外参考图 `refs/`）并追加历史记录，不再在后端生成像素图 |
| `list_sessions` / `resolve_session_dir` | 会话列表聚合（置顶排序）与定位 |
| `migrate_outputs` | 仅 `server.py`：启动时把旧布局的 `outputs/` 整体搬进一个请求目录 |
| `handle_generate` / `handle_edit` / `handle_summarize_title` / `handle_rename_session` / `handle_pin_session` / `handle_delete_session` / `handle_save_state` | 各接口处理函数 |

### 6.2 API 接口（`server.py` 与 `worker.js` 完全一致）

| 方法和路径 | 请求体 | 返回 |
|---|---|---|
| `GET /api/config` | | 画面比例选项、目标像素尺寸 `target_sizes`、可选关键字标签 `prompt_tags`、参考图上限、默认模型及可选模型配置 `models`、是否读到了 key |
| `GET /api/sessions` | | 所有非空历史请求的摘要列表（置顶优先，其余按时间倒序，含标题、置顶状态、版本数、缩略图、尺寸） |
| `GET /api/history` | 可选 `?session=<目录名>` | 指定或当前请求：`{"session": 目录名或 null, "entries": 历史记录数组, "meta": 会话元数据, "ui_state": 本地保存状态}` |
| `POST /api/state` | 当前页面、会话、选中版本、视图、勾选及草稿等 | 合并写入 `state.json` 并返回最新状态 |
| `POST /api/generate` | `model`、`shape_id`、`subject`、`tags`、`prompt_enhance`、`uploads` | `{"session": 目录名, "entry": 新的历史记录, "meta": 会话元数据}`（若当前请求已有记录则自动新建请求目录） |
| `POST /api/edit` | `session`、`model`、`parent_id`、`instruction`、`reference_ids`、`input_ids`、`uploads` | 新的历史记录（同时将额外上传参考图存至 `<请求>/<id>/refs/`） |
| `POST /api/summarize_title` | `subject` | `{"title": "提炼后的简短标题或空字符串"}`（前端在生图时并行异步调用） |
| `POST /api/session` | `{}` | 若当前目录为空则直接复用，否则新建一个请求，返回格式同 `/api/history` |
| `POST /api/session/rename` | `session`、`title` | 更新 `<请求>/meta.json` 中的自定义会话名称（空值恢复默认） |
| `POST /api/session/pin` | `session`、`pinned` | 置顶或取消置顶指定会话 |
| `POST /api/session/delete` | `session` | 删除整个指定会话目录/前缀（若为当前会话则同步重置回首页） |
| `GET /outputs/<请求>/<路径>` | | 图片文件（`.png`/`.jpg`/`.jpeg`/`.webp`） |

`uploads` 可以是 data URI 字符串数组或 `{"name", "data_url"}` 对象数组。生成时上传的参考图会保存到 `<请求>/inputs/`，编辑时额外上传的参考图会保存到 `<请求>/<id>/refs/`，便于历史版本随时追溯预览。出错时返回 `{"error": "……"}` 和对应的 HTTP 状态码。

### 6.3 存储（本地 `outputs/` 与云端 R2 同构）

分两层：一次"请求"（代码里叫 session）是一级目录/前缀；请求里的每个版本是一个子目录/前缀。**无论本地还是云端 R2，都只存储原图、参考图与 JSON 元数据，不存储派生像素图。**

```
outputs/ (或 R2 bucket 根目录)
  state.json                     当前完整的绘画与界面状态（刷新恢复用）
  <请求>/history.json            这次请求的所有版本记录
  <请求>/meta.json               会话自定义名称与置顶状态（有修改或自动命名时创建）
  <请求>/inputs/input-01.png     生成时上传的初始参考图（按原格式保存，供编辑页展示和复用）
  <请求>/<id>/original.png       MiniMax 返回的原图，一个字节都不改
  <请求>/<id>/refs/ref-01.png    修改时额外上传的参考图（按原格式保存，供历史版本追溯预览）
```

- 请求目录名形如 `20261206-185012-a1b2`，版本目录名形如 `20261206-182825-19793e`，都是时间加随机后缀。
- 当前工作状态（所在页面、当前请求目录、选中版本、预览视图、勾选状态与输入框草稿）保存在 `outputs/state.json`，刷新页面自动恢复，不会丢状态或强行跳回首页。
- 顶部左侧菜单按钮可打开历史抽屉，列出所有非空历史请求，点击即可切换到任意历史继续查看或编辑；编辑页顶部正中央加粗显示当前请求目录名，下方小字显示模型、比例与尺寸预设。
- 初始空状态或从抽屉点 `New` 回到首页不会创建空目录；只有在首页真正发起生成并成功后，如果最新目录已有记录才会自动新建目录（空目录则直接复用）。
- 所有历史版本不可删除，保持完整追溯链。
- 服务启动时如果发现旧布局（`outputs/history.json` 直接在 `outputs/` 下），会把它连同所有版本目录整体搬进一个新的请求目录。

`history.json` 是一个数组，每条记录的字段：

| 字段 | 含义 |
|---|---|
| `id` | 版本编号，也是目录名 |
| `kind` | `generate` 或 `edit` |
| `parent` | 被修改的版本的 `id`；生成的图为 `null` |
| `shape_id` / `shape_label` / `output_size` | 仅 `generate` 记录：初始生成时预设的比例与输出尺寸 |
| `input_images` | 仅 `generate` 记录：保存到 `inputs/` 的初始参考图列表（`id`/`name`/`file`/`url`） |
| `reference_ids` | 修改时额外携带的其他版本 |
| `input_ids` | 修改时勾选复用的初始输入图 `id` |
| `upload_count` | 本次请求上传了几张本地参考图 |
| `user_text` | 用户输入的主体描述或修改要求 |
| `prompt` | 实际发给 MiniMax 的完整提示词 |
| `revised_prompt` | MiniMax 增强后实际使用的提示词 |
| `image` | 原图的访问路径 |
| `pixels` | `{"16x32": 访问路径, ……}`，各尺寸像素图 |
| `actual_size` | 原图的真实尺寸，从 PNG 文件头读出 |
| `usage` | MiniMax 响应里的用量，原样保存 |

迁移过来的旧记录可能没有 `reference_ids`、`upload_count`、`usage`，并带有已废弃的 `size_id`、`grid_constraint` 字段，代码对这些情况都做了兼容。

### 6.4 尺寸

生成和像素化是分开的两件事：

| 生成时选的画面比例 | 请求尺寸 | 自动生成的像素图 |
|---|---|---|
| Square 1:1 | 1024×1024 | 16×16、32×32、64×64 |
| Tall 1:2 | 768×1536 | 16×32、32×64 |
| Wide 2:1 | 1536×768 | 32×16、64×32 |

请求尺寸是同比例所有目标尺寸的整数倍，所以像素化时每格的边长是整数。要增加比例或目标尺寸，改 `SHAPE_OPTIONS` 和 `TARGET_SIZES`，并保证这个整数倍关系以及 MiniMax 的面积下限。

### 6.5 像素化算法

像素化已迁移至浏览器端 `web/app.js` 的 `pixelateImageData(sourceData, sourceWidth, sourceHeight, width, height)`（与 `server.py` 保留的 `pixelate` 算法一致）：把原图按目标尺寸分成格子，每格取**出现最多的颜色**，生成 Canvas data URL 缓存在前端内存中供预览与下载，不写入磁盘或 R2。

- 用"出现最多"而不是"平均"：平均会在色块交界处混出原图里没有的中间色，边缘发灰。
- 投票前先把颜色的每个通道抹掉低 3 位，把相近的颜色归为一类，避免细微色差分散票数；胜出的那一类里再取出现最多的原始颜色，保证不产生原图里没有的颜色。
- 目前只做这一步。输出是 RGB，没有透明通道，颜色数没有限制。

### 6.6 页面

采用单页内切换（URL 不变），Gemini 风格（支持日/夜间模式切换，完整 UI 设计规范已沉淀为 Skill：`.agents/skills/gemini-studio-ui/SKILL.md`），分为两个页面（`main` 元素上的 `home` 和 `editor` 类，在 `app.js` 的 `setPage` 里切换），并根据视口宽度自适应导航形态：

- **响应式导航**：
  - 宽屏（`>= 1400px`）：首页与编辑页统一常驻左侧 360px 历史侧边栏（顶部显示衬线品牌标题 `Pixel Art Generator`，左下角常驻主题切换按钮），隐藏折叠菜单按钮。
  - 非宽屏（`< 1400px`）：点击左上角汉堡菜单按钮，在按钮下方弹出圆角悬浮历史抽屉，主题切换按钮随抽屉显示在其左下角。
  - 窄屏（`<= 900px`）：编辑页左右分栏自动切换为上下单栏流式布局。
  - 手机端（`<= 640px`）：首页工具栏改为单行排列（`+` 上传按钮、收起仅显示 `Size`/`尺寸` 且展开显示完整比例与像素尺寸的下拉列表、收起仅显示 `Model`/`模型` 且展开显示完整模型名的下拉列表、`↑` 发送按钮）；上传参考图改为一行一个，显示复选框、缩略图、超长自动截断的文件名（优先保证不撑破容器宽度）与移除按钮；关键字标签区默认折叠，由胶囊按钮展开/收起（已选时展示计数）；编辑页隐藏顶栏品牌标题避免与会话标题重叠，`Output` 尺寸切换改为 `Size`/`尺寸` 下拉列表，编辑页及会话/版本信息弹窗均支持高度不足时整体滚动，触屏设备默认展示列表行操作按钮并禁用悬浮 tooltip。
- **首页（Home）**：视觉重心位于视口正中略偏上，衬线大标题 `What would you like to draw?` 下方为大圆角输入卡片，包含主体描述、正方形上传参考图（点击弹出模态大图预览、左下角细边框 checkbox 勾选、右上角 `×` 删除）、`+` 添加参考图按钮、分段胶囊比例选择（悬浮提示请求尺寸）、Gemini 风格自定义模型下拉菜单（`MiniMax H3` / `MiniMax H3 Fast`）和圆形 `↑` 生成按钮。点击生成后立刻进入编辑页。
- **编辑页（Editor）**：顶栏居中胶囊按钮展示当前会话标题（点击打开 Session info 弹窗，支持行内重命名），右侧提供新会话图标按钮；桌面端自适应浏览器视口高度（图片画布使用 CSS Container Query `cqw/cqh` 随窗口高度实时等比缩放）。界面分为两栏：
  - 左边是 Output：顶部为分段胶囊视图切换（`Original (WxH)` 与各像素尺寸）、圆形 `i` 详情按钮（打开当前版本的 Version info 卡片）和圆形下载按钮；下方为纯净画布区（加载中显示极简旋转 loading 图标）。
  - 右边是 Versions & Edit：上方为不可删除的单选历史版本列表（每条标注来源与参考图数，悬停显示右侧 `i` 按钮弹出 Version info 详情卡片，支持 `↑/↓` 切换版本、查看 Images / Prompt 切换 / Usage 明细，图片均可点击放大预览）；下方为圆角修改会话框（顶部统一展示初始上传参考图和本次新上传参考图，左侧 `+` 添加参考图、右侧 `↑` 发送修改）。

一次请求里只能生成一次，之后都在编辑页里修改。要重新生成，点击编辑页右上角新会话图标按钮回到首页并提交新的 Generate；也可以在左侧历史列表随时点选任意过往绘画进入编辑页继续查看或修改。

**修改时携带多张图**：一次请求最多 16 张，顺序固定，方便在修改要求里按 "图1、图2……" 引用。历史版本严格单选，只作为基准图；参考图全部来自上传图片。

1. Picture 1：当前选中的历史版本，也就是唯一的基准图。
2. 之后：勾选的初始上传输入图（来自 `<请求>/inputs/`）。
3. 最后：在修改面板额外上传并勾选的本地图片（提交后落盘至 `<请求>/<id>/refs/`）。

**上传的参考图**：选择文件后，图片以正方形缩略图瓷砖显示在输入框上方（点击放大预览、左下角复选框、右上角 `×` 删除），默认勾选，只有勾选的才会随请求发送。多次选择会累加。修改成功后会自动取消所有参考图的勾选，缩略图保留便于复用。

## 7. 提示词策略

当前的生成提示词（`build_generate_prompt`）由**基础画风约束** + **首页勾选的可选关键字标签**动态拼装：

基础部分（每次生成默认包含）：

```
扁平卡通风格的游戏美术素材：{主体描述}。
要求：
1. 纯色平涂的大色块，每个部位只用一两种颜色，色块之间边界清晰、明暗对比强。
2. 不要渐变、柔和阴影、高光过渡、纹理、噪点或细碎的小装饰。
3. 关键特征放大、加粗、简化，一眼就能认出是什么，不要细线条和细长的部件。
4. 使用有限的调色板，整张图的颜色不超过 16 种，相邻部位用差别明显的颜色。
```

可选关键字标签（`PROMPT_TAGS`，首页输入框下方以胶囊按钮展示，支持中英文双语显示及多选，共 22 项）：覆盖角色与生物（`Q 版`、`游戏角色`、`NPC`、`怪物 / 生物`、`头像 / 立绘`）、UI 与装备道具（`游戏图标`、`技能图标`、`UI 元素`、`武器`、`防具 / 装备`、`道具 / 物品`）、场景与特效（`游戏场景`、`建筑 / 物件`、`植物 / 自然`、`地形瓦片`、`特效`）以及构图视角与描边（`单个主体`、`纯色背景`、`俯视视角`、`横版侧视`、`等距 2.5D`、`深色粗描边`）。勾选后按顺序追加为编号要求，不再写死 Q 版角色。

设计原则：

- **不要求模型画像素画**，提示词里不出现"像素画"或"pixel art"，也不写网格、格数、每格大小。原因见第 8 节。
- 要的是一张**"像素化之后仍然看得清"**的图：大色块、边界清晰、特征放大简化。细的东西缩小后最先消失；颜色相近的两块缩小后会糊成一块。
- 纯色背景（`纯色背景`）和居中单主体（`单个主体`）改为可选项，画角色/道具图标时勾选方便后续抠图，画完整场景时可不勾选。

修改提示词（`build_edit_prompt`）要求只改指定的部分，保持图1的画风、比例、构图和背景不变，不增加新的颜色（已去掉写死的"Q 版夸张比例"）。

## 8. 已有结论

这些是实测得出的，继续工作前请先了解，避免重复踩坑。

- **模型遵守不了像素网格约束**。提示词里写明"N×N 网格、每格 M×M 像素、对齐网格"，甚至补上整张图的尺寸，画出来的格数和方块大小仍然不对（例如要求 64 格，目测约 38 格，且方块大小不统一）。所以网格约束和"像素画"字样都已从提示词里删掉，规格由后处理保证。
- **文件尺寸由接口的 `size` 参数保证**，始终正确，和提示词无关。
- **"扁平卡通加大色块"的提示词效果明显更好**。同一个主体"手持长魔法杖的法师"，旧的像素画提示词画出的道具认不出是法杖；新提示词画出的是造型清楚的 Q 版法师，纯色平涂，背景是单一的绿色，32×64 像素化后仍能认出帽子、脸、法杖和披风。
- **仍然存在的问题**（来自少量样本的目测，不是统计结论）：
  - 主体会贴到甚至超出画面边缘（帽子、披风被裁掉一点），和"尽量占满画面"的要求有关，可能需要调。
  - 姿态要求不一定被遵守（要求"法杖倾斜握持"，画出来是竖直的）。
  - 原图里有少量柔和的明暗过渡，颜色数是否真的不超过 16 没有测过。
- **token 用量**：一次不带参考图的 768×1536 生成是 4321 tokens（输入 226，输出 4095）。带参考图的请求没有记录过。
- 接口无状态，用量不会随修改轮数累积，只取决于本次请求带了多少张图。

## 9. 下一步

按顺序推进，每一步做完、由用户确认后再做下一步，不要提前实现后面的功能。

### 9.1 完成当前功能的验证

- 试一次生成时上传参考图、一次携带多张图的修改，确认本地与线上 Worker + R2 均正常。
- 观察模型是否真的按"图1、图2"的编号理解多张参考图。

### 9.2 后处理

在 `pixelate` 的基础上继续，候选做法：

- **调色板量化**：把像素图的颜色收敛到固定的调色板（由用户指定，或从图中提取后锁定），不做抖动。
- **抠背景**：识别纯色背景并抠成透明，输出带透明通道的 PNG。可以让提示词指定一个调色板之外的背景色。
- **规则检查**：格内颜色一致度（判断一格里是否混了多种颜色）、量化误差、颜色数、四边是否全为背景色（判断主体是否被裁切）。

原则：原图必须原样保存，后处理的结果另存，不能覆盖原图，否则无法判断模型输出本身是否正确。

### 9.3 Agent 循环

1. 生成若干候选，逐个后处理。
2. 规则检查打分，再交给 M4 看放大后的结果，按固定清单输出结构化评审（像不像、细节是否丢失等规则判断不了的东西）。
3. 决策：接受、带修改指令走图片编辑，或追加约束后重新生成。每类失败对应一条提示词约束片段。
4. 设轮数上限，记录每轮的提示词、原图、后处理结果和得分。

### 9.4 帧动画

- 以基准帧和上一帧为参考图逐帧编辑，调色板沿用基准帧。
- 对比另一种做法：一次生成整张 sprite sheet 再切分。
- 连续性检查：相邻帧像素差异比例、包围盒和重心漂移、轮廓面积变化、循环首尾差异。

### 9.5 计划中的最终输出格式

- 目标尺寸的索引色 PNG（带透明）、放大预览图、元数据 JSON（调色板、检查结果、提示词历史）。
- 动画阶段增加 sprite sheet、GIF 和帧信息 JSON。

## 10. 未解决的问题

- **海外站地址未核实**：用海外 key 时 `MINIMAX_BASE_URL` 该填什么，没有在文档里确认过。
- **单张费用未确认**：只知道按 token 计费的单价，没有换算过单张的金额。
- **带参考图的生成无法关闭 Prompt 增强**：它走的是图片编辑接口，这是 MiniMax 的限制。
- **没有自动化测试**。验证方式目前是启动服务后在页面上手动操作。

## 11. 协作约定

这些是项目所有者的要求，接手的人或 AI 请遵守。

- 用中文交流。
- **不要自行安装依赖**。需要什么依赖告诉用户，由用户手动安装。
- **运行任何脚本前先问用户使用哪个 conda 环境**，不要在不确定的环境里运行。
- 修改聚焦任务本身，最小改动，不动无关代码，不删无关注释。
- 一步一步来，从简单开始，不要提前实现后续步骤的功能。
- 没有实际运行验证过的东西，要明确告诉用户没有验证过。
- 涉及 MiniMax 接口的能力和限制，以官方文档为准，不要凭印象；模型和接口更新很快。
