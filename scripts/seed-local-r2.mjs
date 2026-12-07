/**
 * 将本地 outputs/ 目录同步到本地 Wrangler 仿真 R2 存储桶（.wrangler/state/v3），
 * 方便执行 `npm run dev` 时直接加载本地已有会话、原图与状态进行 UI 调试。
 *
 * 用法：
 *   node scripts/seed-local-r2.mjs            # 全量同步 outputs/ 到本地 R2
 *   node scripts/seed-local-r2.mjs --if-empty # 仅在本地 R2 尚无会话数据时同步
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPlatformProxy } from "wrangler";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUTPUTS_DIR = path.join(ROOT, "outputs");
const PERSIST_DIR = path.join(ROOT, ".wrangler", "state", "v3");

const CONTENT_TYPES = {
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

async function collectFiles(dir, prefix = "") {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const results = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    const key = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...(await collectFiles(fullPath, key)));
    } else if (entry.isFile()) {
      results.push({ fullPath, key });
    }
  }
  return results;
}

async function main() {
  const ifEmpty = process.argv.includes("--if-empty");
  const files = await collectFiles(OUTPUTS_DIR);
  if (files.length === 0) {
    return;
  }

  const { env, dispose } = await getPlatformProxy({
    configPath: path.join(ROOT, "wrangler.jsonc"),
    persist: { path: PERSIST_DIR },
  });

  try {
    const bucket = env.OUTPUTS;
    if (!bucket) {
      throw new Error("未找到 OUTPUTS R2 绑定，请检查 wrangler.jsonc。");
    }

    if (ifEmpty) {
      const listed = await bucket.list({ limit: 20 });
      const hasSessions = listed.objects.some((obj) => obj.key.includes("/"));
      if (hasSessions) {
        return;
      }
    }

    for (const file of files) {
      const ext = path.extname(file.key).toLowerCase();
      const contentType = CONTENT_TYPES[ext] || "application/octet-stream";
      const data = await fs.readFile(file.fullPath);
      await bucket.put(file.key, data, {
        httpMetadata: { contentType },
      });
    }

    console.log(`[seed-local-r2] 已将 outputs/ 中的 ${files.length} 个文件同步到本地 Wrangler R2。`);
  } finally {
    await dispose();
  }
}

main().catch((err) => {
  console.error("[seed-local-r2] 同步失败:", err);
  process.exit(1);
});
