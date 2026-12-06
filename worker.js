/**
 * 像素艺术生成器的 Cloudflare Worker 后端。
 *
 * - 通过 Workers Static Assets 托管 web/ 静态页面。
 * - 将生图/改图请求转发给 MiniMax，API key 从 Worker Secrets 读取。
 * - 将所有会话、原图、参考图、像素图和 UI 状态持久化到 Cloudflare R2（binding: OUTPUTS）。
 * - 像素化在浏览器端 Canvas 完成，并通过 /api/pixels 回传保存到 R2，避免占用 Worker CPU/内存。
 */

const HISTORY_NAME = "history.json";
const ORIGINAL_NAME = "original.png";
const INPUTS_DIR_NAME = "inputs";
const REFS_DIR_NAME = "refs";
const META_NAME = "meta.json";
const STATE_NAME = "state.json";

const DEFAULT_MINIMAX_BASE_URL = "https://api.minimax.cn/v1";
const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";
const DEFAULT_DEEPSEEK_MODEL = "deepseek-chat";

const MODEL_OPTIONS = [
  { id: "MiniMax-H3-Image", label: "MiniMax H3" },
  { id: "MiniMax-H3-Image-Highspeed", label: "MiniMax H3 Fast" },
];
const IMAGE_MODELS = MODEL_OPTIONS.map((o) => o.id);
const IMAGE_MODEL = MODEL_OPTIONS[0].id;
const MAX_REFERENCE_IMAGES = 16;

const SHAPE_OPTIONS = {
  "1:1": { label: "Square 1:1", output_size: "1024x1024" },
  "1:2": { label: "Tall 1:2", output_size: "768x1536" },
  "2:1": { label: "Wide 2:1", output_size: "1536x768" },
};

const TARGET_SIZES = [
  { width: 16, height: 16 },
  { width: 32, height: 32 },
  { width: 64, height: 64 },
  { width: 16, height: 32 },
  { width: 32, height: 64 },
  { width: 32, height: 16 },
  { width: 64, height: 32 },
];

const IMAGE_MIME_TO_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
};

const IMAGE_EXT_TO_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toDataUri(bytes, mime = "image/png") {
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

function parseDataUri(dataUri) {
  if (typeof dataUri !== "string" || !dataUri.startsWith("data:") || !dataUri.includes(";base64,")) {
    throw new ApiError(400, "Uploaded reference images are invalid.");
  }
  const idx = dataUri.indexOf(";base64,");
  const mime = dataUri.slice(5, idx).toLowerCase();
  if (!IMAGE_MIME_TO_EXT[mime]) {
    throw new ApiError(400, `Unsupported reference image format: ${mime}`);
  }
  try {
    return { mime, bytes: base64ToBytes(dataUri.slice(idx + 8)) };
  } catch {
    throw new ApiError(400, "Uploaded reference image data is corrupted.");
  }
}

function pngSize(bytes) {
  if (!bytes || bytes.length < 24) {
    return "0x0";
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return `${width}x${height}`;
}

function formatTimestampId(suffixLen = 4) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const randBytes = new Uint8Array(Math.ceil(suffixLen / 2));
  crypto.getRandomValues(randBytes);
  const hex = Array.from(randBytes, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, suffixLen);
  return `${stamp}-${hex}`;
}

function formatIdTimestamp(identifier) {
  if (typeof identifier === "string" && identifier.length >= 15 && identifier[8] === "-") {
    const datePart = identifier.slice(0, 8);
    const timePart = identifier.slice(9, 15);
    if (/^\d{8}$/.test(datePart) && /^\d{6}$/.test(timePart)) {
      return `${datePart.slice(0, 4)}-${datePart.slice(4, 6)}-${datePart.slice(6, 8)} ${timePart.slice(0, 2)}:${timePart.slice(2, 4)}`;
    }
  }
  return "";
}

function cleanSecret(val) {
  return String(val || "")
    .trim()
    .replace(/^['"]+|['"]+$/g, "");
}

function buildGeneratePrompt(subject, hasReferences) {
  let prompt =
    `Q 版扁平卡通风格的游戏角色素材：${subject}。\n` +
    "要求：\n" +
    "1. 纯色平涂的大色块，每个部位只用一两种颜色，色块之间边界清晰、明暗对比强。\n" +
    "2. 不要渐变、柔和阴影、高光过渡、纹理、噪点或细碎的小装饰。\n" +
    "3. Q 版夸张比例：头大身小，眼睛、嘴等五官画得大而简单，手脚粗短但清楚可辨。\n" +
    "4. 服装、道具和武器的关键特征放大、加粗、简化，一眼就能认出是什么，不要细线条和细长的部件。\n" +
    "5. 使用有限的调色板，整张图的颜色不超过 16 种，相邻部位用差别明显的颜色。\n" +
    "6. 只画一个完整的主体，居中并尽量占满画面，四周只留少量空隙。\n" +
    "7. 背景是与主体颜色差别明显的单一纯色，不要地面、投影、文字、边框或水印。";
  if (hasReferences) {
    prompt += "\n8. 所提供的图片（图1、图2……）是参考图，具体怎么参考以上面的描述为准。";
  }
  return prompt;
}

function buildEditPrompt(instruction, referenceCount) {
  let prompt =
    `修改图1：${instruction}。\n` +
    "除上述修改外，保持图1的主体、构图、配色和背景不变。\n" +
    "保持图1的画风：纯色平涂的大色块，边界清晰，Q 版夸张比例，" +
    "不要渐变、柔和阴影、纹理或细线条，不要增加新的颜色。";
  if (referenceCount > 1) {
    prompt += `\n图2 到图${referenceCount} 是参考图，只按上面的修改要求使用，输出的仍然是修改后的图1。`;
  }
  return prompt;
}

// --- R2 读写辅助函数 ---

async function r2GetJson(bucket, key, fallback) {
  const obj = await bucket.get(key);
  if (!obj) {
    return fallback;
  }
  try {
    return await obj.json();
  } catch {
    return fallback;
  }
}

async function r2PutJson(bucket, key, value) {
  await bucket.put(key, JSON.stringify(value, null, 2), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
}

async function listSessionNames(bucket) {
  const names = [];
  let cursor;
  do {
    const listed = await bucket.list({ delimiter: "/", cursor });
    for (const prefix of listed.delimitedPrefixes || []) {
      const name = prefix.replace(/\/$/, "");
      if (name) {
        names.push(name);
      }
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  names.sort();
  return names;
}

async function loadHistory(bucket, sessionName) {
  const data = await r2GetJson(bucket, `${sessionName}/${HISTORY_NAME}`, []);
  return Array.isArray(data) ? data : [];
}

async function writeHistory(bucket, sessionName, history) {
  await r2PutJson(bucket, `${sessionName}/${HISTORY_NAME}`, history);
}

async function loadSessionMeta(bucket, sessionName) {
  const data = await r2GetJson(bucket, `${sessionName}/${META_NAME}`, {});
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

async function writeSessionMeta(bucket, sessionName, meta) {
  await r2PutJson(bucket, `${sessionName}/${META_NAME}`, meta);
}

async function loadUiState(bucket) {
  const data = await r2GetJson(bucket, STATE_NAME, {});
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

async function writeUiState(bucket, state) {
  await r2PutJson(bucket, STATE_NAME, state);
}

async function updateUiState(bucket, updates) {
  const current = await loadUiState(bucket);
  const next = { ...current, ...updates };
  await writeUiState(bucket, next);
  return next;
}

function isSafeSegment(name) {
  return typeof name === "string" && /^[a-zA-Z0-9._-]+$/.test(name) && !name.includes("..");
}

async function resolveSessionName(bucket, requestedName) {
  const existing = await listSessionNames(bucket);
  if (!existing.length) {
    throw new ApiError(404, "No session found.");
  }
  const trimmed = (requestedName || "").trim();
  const uiState = trimmed ? {} : await loadUiState(bucket);
  const target = trimmed || uiState.session;
  if (target) {
    if (existing.includes(target)) {
      return target;
    }
    if (trimmed) {
      throw new ApiError(404, `Session not found: ${target}`);
    }
  }
  return existing[existing.length - 1];
}

// --- 外部 API 调用 ---

async function callMinimax(env, path, payload) {
  const apiKey = cleanSecret(env.MINIMAX_API_KEY);
  if (!apiKey) {
    throw new ApiError(500, "MINIMAX_API_KEY is not set in Worker secrets.");
  }
  const baseUrl = (env.MINIMAX_BASE_URL || DEFAULT_MINIMAX_BASE_URL).replace(/\/+$/, "");
  let response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    throw new ApiError(502, `Request to MiniMax failed: ${error.message || error}`);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new ApiError(502, `MiniMax returned HTTP ${response.status}: ${text.slice(0, 2000)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(502, "MiniMax returned invalid JSON.");
  }
}

async function requestImage(env, prompt, size, referenceUris, promptEnhance = false, model = IMAGE_MODEL) {
  const payload = {
    model,
    prompt,
    size,
    n: 1,
    output_format: "png",
    response_format: "b64_json",
  };
  let result;
  if (referenceUris.length > 0) {
    payload.images = referenceUris.map((uri) => ({ image_url: uri }));
    result = await callMinimax(env, "/images/edits", payload);
  } else {
    payload.disable_prompt_enhanced = !promptEnhance;
    result = await callMinimax(env, "/images/generations", payload);
  }

  const items = result.data || [];
  if (!items.length) {
    throw new ApiError(502, `MiniMax returned no image: ${JSON.stringify(result).slice(0, 2000)}`);
  }
  const item = items[0];
  if (item.error) {
    throw new ApiError(
      502,
      `Image generation failed (${item.error.code}): ${item.error.message}`
    );
  }
  if (item.b64_json) {
    return { bytes: base64ToBytes(item.b64_json), item, result };
  }
  if (item.url) {
    const imgRes = await fetch(item.url);
    if (!imgRes.ok) {
      throw new ApiError(502, `Failed to download image from MiniMax URL (HTTP ${imgRes.status}).`);
    }
    return { bytes: new Uint8Array(await imgRes.arrayBuffer()), item, result };
  }
  throw new ApiError(502, "MiniMax response contains neither b64_json nor url.");
}

async function summarizeSessionTitle(env, subject) {
  const apiKey = cleanSecret(env.DEEPSEEK_API_KEY);
  if (!apiKey || !subject) {
    return "";
  }
  const baseUrl = (env.DEEPSEEK_BASE_URL || DEFAULT_DEEPSEEK_BASE_URL).replace(/\/+$/, "");
  const model = (env.DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_MODEL).trim() || DEFAULT_DEEPSEEK_MODEL;
  const payload = {
    model,
    messages: [
      {
        role: "system",
        content:
          "你是一个绘画会话命名助手。根据用户的绘画主体描述，提炼一个简短直观的标题。" +
          "中文控制在 4 到 10 个字，英文控制在 2 到 5 个词，跟随用户输入语言。" +
          "只输出标题本身，不要加引号、书名号、句号或任何解释。",
      },
      { role: "user", content: subject.slice(0, 1000) },
    ],
    max_tokens: 32,
    temperature: 0.3,
    stream: false,
  };
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      return "";
    }
    const data = await res.json();
    const content = (((data.choices || [])[0] || {}).message || {}).content || "";
    const firstLine = content.trim().split(/\r?\n/)[0] || "";
    return firstLine.trim().replace(/^["'“”‘’《》【】。.!！?？]+|["'“”‘’《》【】。.!！?？]+$/g, "").slice(0, 60);
  } catch {
    return "";
  }
}

function resolveModel(body) {
  const model = String(body.model || IMAGE_MODEL).trim();
  if (!IMAGE_MODELS.includes(model)) {
    throw new ApiError(400, `Unsupported model: ${model}`);
  }
  return model;
}

function readUploads(body) {
  const uploads = body.uploads || [];
  if (!Array.isArray(uploads)) {
    throw new ApiError(400, "Uploaded reference images are invalid.");
  }
  return uploads.map((item, idx) => {
    let name;
    let dataUrl;
    if (typeof item === "string") {
      name = `upload-${idx + 1}`;
      dataUrl = item;
    } else if (item && typeof item === "object") {
      name = String(item.name || "").trim() || `upload-${idx + 1}`;
      dataUrl = item.data_url;
    } else {
      throw new ApiError(400, "Uploaded reference images are invalid.");
    }
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) {
      throw new ApiError(400, "Uploaded reference images are invalid.");
    }
    return { name, data_url: dataUrl };
  });
}

async function saveInputImages(bucket, sessionName, uploads) {
  if (!uploads.length) {
    return [];
  }
  const saved = [];
  for (let i = 0; i < uploads.length; i++) {
    const { mime, bytes } = parseDataUri(uploads[i].data_url);
    const ext = IMAGE_MIME_TO_EXT[mime];
    const inputId = `input-${String(i + 1).padStart(2, "0")}`;
    const filename = `${inputId}${ext}`;
    await bucket.put(`${sessionName}/${INPUTS_DIR_NAME}/${filename}`, bytes, {
      httpMetadata: { contentType: mime },
    });
    saved.push({
      id: inputId,
      name: uploads[i].name,
      file: filename,
      url: `/outputs/${sessionName}/${INPUTS_DIR_NAME}/${filename}`,
    });
  }
  return saved;
}

async function saveEntryRefImages(bucket, sessionName, entryId, uploads) {
  if (!uploads.length) {
    return [];
  }
  const saved = [];
  for (let i = 0; i < uploads.length; i++) {
    const { mime, bytes } = parseDataUri(uploads[i].data_url);
    const ext = IMAGE_MIME_TO_EXT[mime];
    const refId = `ref-${String(i + 1).padStart(2, "0")}`;
    const filename = `${refId}${ext}`;
    await bucket.put(`${sessionName}/${entryId}/${REFS_DIR_NAME}/${filename}`, bytes, {
      httpMetadata: { contentType: mime },
    });
    saved.push({
      id: refId,
      name: uploads[i].name,
      file: filename,
      url: `/outputs/${sessionName}/${entryId}/${REFS_DIR_NAME}/${filename}`,
    });
  }
  return saved;
}

async function saveEntry(bucket, sessionName, imageBytes, fields, extraUploads = null) {
  const entryId = formatTimestampId(6);
  await bucket.put(`${sessionName}/${entryId}/${ORIGINAL_NAME}`, imageBytes, {
    httpMetadata: { contentType: "image/png" },
  });
  const extraFields = { ...fields };
  if (extraUploads !== null) {
    extraFields.upload_images = await saveEntryRefImages(bucket, sessionName, entryId, extraUploads);
  }
  const entry = {
    id: entryId,
    image: `/outputs/${sessionName}/${entryId}/${ORIGINAL_NAME}`,
    pixels: {},
    actual_size: pngSize(imageBytes),
    ...extraFields,
  };
  const history = await loadHistory(bucket, sessionName);
  history.push(entry);
  await writeHistory(bucket, sessionName, history);
  return entry;
}

// --- 业务接口处理函数 ---

async function listSessions(bucket) {
  const names = (await listSessionNames(bucket)).reverse();
  const summaries = (
    await Promise.all(
      names.map(async (sessionName) => {
        const [history, meta] = await Promise.all([
          loadHistory(bucket, sessionName),
          loadSessionMeta(bucket, sessionName),
        ]);
        if (!history.length) {
          return null;
        }
        const root = history.find((item) => item.kind === "generate") || history[0];
        const latest = history[history.length - 1];
        const customTitle = String(meta.title || "").trim();
        return {
          session: sessionName,
          title: customTitle || root.user_text || sessionName,
          custom_title: customTitle,
          pinned: Boolean(meta.pinned),
          pinned_at: meta.pinned_at || 0,
          count: history.length,
          created_at: formatIdTimestamp(history[0].id || sessionName),
          updated_at: formatIdTimestamp(latest.id || sessionName),
          thumbnail: latest.image,
          model: root.model,
          shape_id: root.shape_id,
          size: root.output_size || root.actual_size,
        };
      })
    )
  ).filter(Boolean);

  summaries.sort((a, b) => {
    if (a.pinned !== b.pinned) {
      return a.pinned ? -1 : 1;
    }
    if (a.pinned) {
      return (b.pinned_at || 0) - (a.pinned_at || 0);
    }
    return 0;
  });
  return summaries;
}

async function handleGenerate(env, body) {
  const bucket = env.OUTPUTS;
  const subject = String(body.subject || "").trim();
  const shapeId = body.shape_id;
  const shape = SHAPE_OPTIONS[shapeId];
  const model = resolveModel(body);
  const uploads = readUploads(body);
  if (!shape) {
    throw new ApiError(400, `Unsupported aspect ratio: ${shapeId}`);
  }
  if (!subject) {
    throw new ApiError(400, "Please describe what to draw.");
  }
  if (uploads.length > MAX_REFERENCE_IMAGES) {
    throw new ApiError(400, `At most ${MAX_REFERENCE_IMAGES} reference images are allowed.`);
  }

  const uploadUris = uploads.map((u) => u.data_url);
  const prompt = buildGeneratePrompt(subject, uploadUris.length > 0);
  const { bytes, item, result } = await requestImage(
    env,
    prompt,
    shape.output_size,
    uploadUris,
    Boolean(body.prompt_enhance),
    model
  );

  const sessionName = formatTimestampId(4);
  const inputImages = await saveInputImages(bucket, sessionName, uploads);
  const entry = await saveEntry(bucket, sessionName, bytes, {
    kind: "generate",
    parent: null,
    model,
    shape_id: shapeId,
    shape_label: shape.label,
    output_size: shape.output_size,
    input_images: inputImages,
    reference_ids: [],
    input_ids: [],
    upload_count: uploads.length,
    user_text: subject,
    prompt,
    revised_prompt: item.revised_prompt || null,
    usage: result.usage || null,
  });

  await updateUiState(bucket, {
    page: "editor",
    session: sessionName,
    current_id: entry.id,
    view: "original",
    reference_ids: [],
    input_ids: [],
    instruction: "",
    subject: "",
  });

  return { session: sessionName, entry, meta: {} };
}

async function handleEdit(env, body) {
  const bucket = env.OUTPUTS;
  const sessionName = await resolveSessionName(bucket, body.session);
  const instruction = String(body.instruction || "").trim();
  const model = resolveModel(body);
  const uploads = readUploads(body);

  const history = await loadHistory(bucket, sessionName);
  const parent = history.find((e) => e.id === body.parent_id);
  if (!parent) {
    throw new ApiError(400, "The image to edit was not found.");
  }
  if (!instruction) {
    throw new ApiError(400, "Please describe the change.");
  }

  const parentObj = await bucket.get(`${sessionName}/${parent.id}/${ORIGINAL_NAME}`);
  if (!parentObj) {
    throw new ApiError(400, "The image file to edit was not found in storage.");
  }
  const parentBytes = new Uint8Array(await parentObj.arrayBuffer());
  const referenceUris = [toDataUri(parentBytes, "image/png")];

  const referenceIds = [];
  for (const refId of body.reference_ids || []) {
    if (refId === parent.id || referenceIds.includes(refId)) {
      continue;
    }
    const refEntry = history.find((e) => e.id === refId);
    if (!refEntry) {
      throw new ApiError(400, `Reference image not found: ${refId}`);
    }
    const refObj = await bucket.get(`${sessionName}/${refEntry.id}/${ORIGINAL_NAME}`);
    if (!refObj) {
      throw new ApiError(400, `Reference image file not found: ${refId}`);
    }
    referenceIds.push(refId);
    referenceUris.push(toDataUri(new Uint8Array(await refObj.arrayBuffer()), "image/png"));
  }

  const rootWithInputs = history.find((e) => Array.isArray(e.input_images) && e.input_images.length);
  const inputMap = new Map(((rootWithInputs && rootWithInputs.input_images) || []).map((it) => [it.id, it]));
  const inputIds = [];
  for (const inputId of body.input_ids || []) {
    if (inputIds.includes(inputId)) {
      continue;
    }
    const inputItem = inputMap.get(inputId);
    if (!inputItem) {
      throw new ApiError(400, `Initial reference image not found: ${inputId}`);
    }
    const inputObj = await bucket.get(`${sessionName}/${INPUTS_DIR_NAME}/${inputItem.file}`);
    if (!inputObj) {
      throw new ApiError(400, `Initial reference image file not found: ${inputId}`);
    }
    const ext = "." + String(inputItem.file || "").split(".").pop().toLowerCase();
    const mime = IMAGE_EXT_TO_MIME[ext] || "image/png";
    inputIds.push(inputId);
    referenceUris.push(toDataUri(new Uint8Array(await inputObj.arrayBuffer()), mime));
  }

  for (const u of uploads) {
    referenceUris.push(u.data_url);
  }
  if (referenceUris.length > MAX_REFERENCE_IMAGES) {
    throw new ApiError(400, `At most ${MAX_REFERENCE_IMAGES} images are allowed per request.`);
  }

  const prompt = buildEditPrompt(instruction, referenceUris.length);
  const { bytes, item, result } = await requestImage(
    env,
    prompt,
    pngSize(parentBytes),
    referenceUris,
    false,
    model
  );

  const entry = await saveEntry(
    bucket,
    sessionName,
    bytes,
    {
      kind: "edit",
      parent: parent.id,
      model,
      reference_ids: referenceIds,
      input_ids: inputIds,
      upload_count: uploads.length,
      user_text: instruction,
      prompt,
      revised_prompt: item.revised_prompt || null,
      usage: result.usage || null,
    },
    uploads
  );

  await updateUiState(bucket, {
    page: "editor",
    session: sessionName,
    current_id: entry.id,
    reference_ids: [],
    input_ids: [],
    instruction: "",
  });

  return entry;
}

async function handleSavePixels(env, body) {
  const bucket = env.OUTPUTS;
  const sessionName = String(body.session || "").trim();
  const entryId = String(body.entry_id || "").trim();
  const pixelsMap = body.pixels;
  if (!isSafeSegment(sessionName) || !isSafeSegment(entryId)) {
    throw new ApiError(400, "Invalid session or entry_id.");
  }
  if (!pixelsMap || typeof pixelsMap !== "object") {
    throw new ApiError(400, "Missing pixels map.");
  }

  const history = await loadHistory(bucket, sessionName);
  const target = history.find((e) => e.id === entryId);
  if (!target) {
    throw new ApiError(404, "Entry not found.");
  }

  const savedPixels = { ...(target.pixels || {}) };
  for (const [sizeName, dataUrl] of Object.entries(pixelsMap)) {
    if (!/^\d+x\d+$/.test(sizeName)) {
      continue;
    }
    const { mime, bytes } = parseDataUri(dataUrl);
    if (mime !== "image/png") {
      continue;
    }
    const key = `${sessionName}/${entryId}/${sizeName}.png`;
    await bucket.put(key, bytes, {
      httpMetadata: { contentType: "image/png" },
    });
    savedPixels[sizeName] = `/outputs/${key}`;
  }

  target.pixels = savedPixels;
  await writeHistory(bucket, sessionName, history);
  return { session: sessionName, entry_id: entryId, pixels: savedPixels };
}

async function handleRenameSession(env, body) {
  const bucket = env.OUTPUTS;
  const sessionName = await resolveSessionName(bucket, body.session);
  const title = String(body.title || "").trim().slice(0, 120);
  const meta = await loadSessionMeta(bucket, sessionName);
  if (title) {
    meta.title = title;
  } else {
    delete meta.title;
  }
  await writeSessionMeta(bucket, sessionName, meta);
  return { session: sessionName, title, meta };
}

async function handlePinSession(env, body) {
  const bucket = env.OUTPUTS;
  const sessionName = await resolveSessionName(bucket, body.session);
  const pinned = Boolean(body.pinned);
  const meta = await loadSessionMeta(bucket, sessionName);
  meta.pinned = pinned;
  if (pinned) {
    meta.pinned_at = Date.now() / 1000;
  } else {
    delete meta.pinned_at;
  }
  await writeSessionMeta(bucket, sessionName, meta);
  return { session: sessionName, pinned, meta };
}

async function handleDeleteSession(env, body) {
  const bucket = env.OUTPUTS;
  const sessionName = String(body.session || "").trim();
  if (!isSafeSegment(sessionName)) {
    throw new ApiError(400, "Invalid session.");
  }

  const prefix = `${sessionName}/`;
  let cursor;
  do {
    const listed = await bucket.list({ prefix, cursor });
    const keys = (listed.objects || []).map((obj) => obj.key);
    if (keys.length) {
      await bucket.delete(keys);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  const uiState = await loadUiState(bucket);
  if (uiState.session === sessionName) {
    await writeUiState(bucket, {
      ...uiState,
      page: "home",
      session: null,
      current_id: null,
      view: "original",
      reference_ids: [],
      input_ids: [],
      instruction: "",
    });
  }
  return { deleted: true, session: sessionName };
}

async function handleSaveState(env, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "State payload must be a JSON object.");
  }
  const allowed = new Set([
    "page",
    "session",
    "current_id",
    "view",
    "reference_ids",
    "input_ids",
    "instruction",
    "subject",
    "shape_id",
    "model",
  ]);
  const filtered = {};
  for (const [k, v] of Object.entries(body)) {
    if (allowed.has(k)) {
      filtered[k] = v;
    }
  }
  return updateUiState(env.OUTPUTS, filtered);
}

async function handleServeOutput(bucket, rawPath) {
  const key = decodeURIComponent(rawPath).replace(/^\/+/, "");
  if (!key || key.includes("..")) {
    return jsonResponse({ error: "File not found." }, 404);
  }
  const extMatch = key.match(/\.[a-zA-Z0-9]+$/);
  const ext = extMatch ? extMatch[0].toLowerCase() : "";
  const contentType = IMAGE_EXT_TO_MIME[ext];
  if (!contentType) {
    return jsonResponse({ error: "File not found." }, 404);
  }
  const obj = await bucket.get(key);
  if (!obj) {
    return jsonResponse({ error: "File not found." }, 404);
  }
  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=3600",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (request.method === "GET") {
        if (path === "/api/config") {
          return jsonResponse({
            shapes: Object.entries(SHAPE_OPTIONS).map(([id, shape]) => ({ id, ...shape })),
            target_sizes: TARGET_SIZES,
            max_reference_images: MAX_REFERENCE_IMAGES,
            model: IMAGE_MODEL,
            models: MODEL_OPTIONS,
            has_api_key: Boolean(cleanSecret(env.MINIMAX_API_KEY)),
          });
        }
        if (path === "/api/sessions") {
          return jsonResponse({ sessions: await listSessions(env.OUTPUTS) });
        }
        if (path === "/api/history") {
          const requestedSession = url.searchParams.get("session");
          const [uiState, existing] = await Promise.all([
            loadUiState(env.OUTPUTS),
            listSessionNames(env.OUTPUTS),
          ]);
          const targetName = requestedSession || uiState.session;
          let sessionName = existing.includes(targetName) ? targetName : null;
          if (requestedSession && !sessionName) {
            return jsonResponse({ error: `Session not found: ${requestedSession}` }, 404);
          }
          if (!sessionName && existing.length) {
            sessionName = existing[existing.length - 1];
          }
          if (sessionName) {
            const [entries, meta] = await Promise.all([
              loadHistory(env.OUTPUTS, sessionName),
              loadSessionMeta(env.OUTPUTS, sessionName),
            ]);
            return jsonResponse({ session: sessionName, entries, meta, ui_state: uiState });
          }
          return jsonResponse({ session: null, entries: [], meta: {}, ui_state: uiState });
        }
        if (path.startsWith("/outputs/")) {
          return handleServeOutput(env.OUTPUTS, path.slice("/outputs/".length));
        }
      }

      if (request.method === "POST" && path.startsWith("/api/")) {
        let body;
        try {
          const text = await request.text();
          body = text ? JSON.parse(text) : {};
        } catch {
          return jsonResponse({ error: "Request body is not valid JSON." }, 400);
        }

        if (path === "/api/generate") {
          return jsonResponse(await handleGenerate(env, body));
        }
        if (path === "/api/edit") {
          return jsonResponse(await handleEdit(env, body));
        }
        if (path === "/api/pixels") {
          return jsonResponse(await handleSavePixels(env, body));
        }
        if (path === "/api/summarize_title") {
          const subject = String(body.subject || "").trim();
          return jsonResponse({ title: subject ? await summarizeSessionTitle(env, subject) : "" });
        }
        if (path === "/api/session") {
          return jsonResponse({ session: formatTimestampId(4), entries: [] });
        }
        if (path === "/api/session/rename") {
          return jsonResponse(await handleRenameSession(env, body));
        }
        if (path === "/api/session/pin") {
          return jsonResponse(await handlePinSession(env, body));
        }
        if (path === "/api/session/delete") {
          return jsonResponse(await handleDeleteSession(env, body));
        }
        if (path === "/api/state") {
          return jsonResponse(await handleSaveState(env, body));
        }
        return jsonResponse({ error: "Unknown endpoint." }, 404);
      }

      // 其余请求交给 Cloudflare Workers Static Assets 托管 web/
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response("Not Found", { status: 404 });
    } catch (error) {
      if (error instanceof ApiError) {
        return jsonResponse({ error: error.message }, error.status);
      }
      return jsonResponse({ error: `Internal server error: ${error.message || error}` }, 500);
    }
  },
};
