/**
 * shared/adapter-assets.mjs — 已实测插件适配资产的注册表与完整性校验
 *
 * 为什么单独一层：gen_bridge（阶段 3 生成）与 apply_adapter_asset（阶段 3 安装）
 * 都要回答同一个问题——"这个 包名@版本 有没有一份**真机验证过**的实现资产"。
 * 两处各写一遍必然漂移；放共享层，单一事实源。
 *
 * 资产目录布局（版本锁定，禁止"差不多能用"）：
 *   assets/adapters/<package>/<version>/manifest.json
 *   assets/adapters/<package>/<version>/files/<包内相对路径>
 */

import path from 'node:path';
import crypto from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { readText } from './utils.mjs';

export const SCHEMA = 'flutter-ohos-expert/adapter-asset@1';
export const DEFAULT_ASSET_DIR = path.resolve(import.meta.dirname, '..', '..', 'assets', 'adapters');

export function sha256Of(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 校验资产 manifest 的必需字段；返回 { ok, errors }。 */
export function validateManifest(m) {
  const errors = [];
  if (!m || typeof m !== 'object') return { ok: false, errors: ['manifest 不是对象'] };
  if (m.schema !== SCHEMA) errors.push(`schema 必须是 ${SCHEMA}（实际：${m.schema ?? 'null'}）`);
  if (!m.package || typeof m.package !== 'string') errors.push('缺 package');
  if (!m.version || typeof m.version !== 'string') errors.push('缺 version');
  if (!Array.isArray(m.files) || m.files.length === 0) errors.push('files 必须是非空数组');
  else {
    for (const [i, f] of m.files.entries()) {
      if (!f?.path || typeof f.path !== 'string') errors.push(`files[${i}] 缺 path`);
      else {
        // 词法检查不够：规范化后仍必须是没有 .. 段的相对路径（"a/../b" 也算越界）。
        const raw = String(f.path);
        const segs = raw.split(/[\\/]+/);
        if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.includes('\0') || segs.includes('..')) {
          errors.push(`files[${i}].path 必须是包内相对路径且不得含 ..（实际：${f.path}）`);
        }
      }
      if (!f?.sha256 || !/^[0-9a-f]{64}$/.test(String(f.sha256))) errors.push(`files[${i}].sha256 不是 64 位十六进制`);
    }
  }
  if (m.pluginPlatforms && m.pluginPlatforms.ohos && !m.pluginPlatforms.ohos.pluginClass) {
    errors.push('pluginPlatforms.ohos 存在时必须有 pluginClass');
  }
  return { ok: errors.length === 0, errors };
}

/** 资产目录 → [{ manifest, dir, manifestPath }]；无效 manifest 进 skipped 并留原因。 */
export async function loadAssetRegistry(assetDir = DEFAULT_ASSET_DIR) {
  const out = [];
  const skipped = [];
  let names = [];
  try { names = await readdir(assetDir, { withFileTypes: true }); } catch { return { assets: out, skipped }; }
  for (const d of names) {
    if (!d.isDirectory()) continue;
    const pkgDir = path.join(assetDir, d.name);
    let versions = [];
    try { versions = await readdir(pkgDir, { withFileTypes: true }); } catch { continue; }
    for (const v of versions) {
      if (!v.isDirectory()) continue;
      const manifestPath = path.join(pkgDir, v.name, 'manifest.json');
      const raw = await readText(manifestPath);
      if (raw == null) continue;
      let manifest;
      try { manifest = JSON.parse(raw); } catch (e) {
        skipped.push({ manifestPath, reason: `JSON 解析失败：${e.message}` });
        continue;
      }
      const vres = validateManifest(manifest);
      if (!vres.ok) { skipped.push({ manifestPath, reason: vres.errors.join('; ') }); continue; }
      out.push({ manifest, dir: path.dirname(manifestPath), manifestPath });
    }
  }
  return { assets: out, skipped };
}

/** 按 包名@精确版本 查资产；无匹配返回 null。 */
export function findAssetFor(registry, name, version) {
  if (!name || !version) return null;
  return registry.assets.find((a) => a.manifest.package === name && a.manifest.version === String(version)) ?? null;
}

/** 校验资产文件存在且哈希一致。 */
export async function verifyAssetFiles(asset) {
  const checks = [];
  for (const f of asset.manifest.files) {
    const full = path.join(asset.dir, 'files', f.path);
    let buf = null;
    try { buf = await readFile(full); } catch { /* 不存在 */ }
    if (buf == null) { checks.push({ path: f.path, ok: false, reason: '文件不存在', full }); continue; }
    const actual = sha256Of(buf);
    checks.push({ path: f.path, ok: actual === f.sha256, expected: f.sha256, actual, full });
  }
  return checks;
}
