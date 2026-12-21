#!/usr/bin/env node
// P54-R5：本地片库/合集/搜索。
// 兼容旧行为：`video library` / `video library --json` 仍然是 videos/ 只读文件列表。
// 新子命令：list / scan / add-watch / tag / collect / collection / search / remove / stats。
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ffmpegPath } from '../lib/ffmpeg.mjs';
import { listLocalVideos } from '../lib/local-video.mjs';
import {
  searchLibrary, scanLocal, addFromWatch, tagLibraryItem, collectLibraryItem,
  createLibraryCollection, removeLibraryItem, libraryStats,
} from '../lib/video/library.mjs';

export const LIBRARY_USAGE = '用法: node video.mjs library [list|scan|add-watch|tag|collect|collection|search|remove|stats] [--json]\n'
  + '  library                     旧行为：列 videos/ 文件\n'
  + '  library list                片库列表 [--q 关键词 --tag 标签 --collection 合集 --kind local|bili]\n'
  + '  library scan                扫 videos/ 建/更新片库\n'
  + '  library add-watch <BV>      从观看历史收 B站 片（只存元数据）\n'
  + '  library tag <id> --tags a,b [--mode add|set|remove]\n'
  + '  library collect <id> <合集 id|名字>\n'
  + '  library collection <名字>   新建合集\n'
  + '  library search <关键词>\n'
  + '  library remove <id>         移到回收站（本地文件）/元数据回收站（B站）\n'
  + '  library stats';

const ACTIONS = new Set(['list', 'scan', 'add-watch', 'tag', 'collect', 'collection', 'create-collection', 'search', 'remove', 'stats']);

function argError(error, hint = LIBRARY_USAGE) {
  return { ok: false, code: 'LIBRARY_ID', error, hint };
}

/**
 * 解析 `video library` 参数（纯函数）。
 * 没给动作（只有 `--json`）→ `legacy`，保持旧输出兼容。
 */
export function parseLibraryArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const out = {
    action: 'legacy', json: false, positionals: [], q: '', tag: '', collection: '', kind: '',
    tags: '', mode: 'add', id: '', unknown: [],
  };
  const rawPositionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i] ?? '');
    if (raw === '--json') { out.json = true; continue; }
    if (['--q', '--tag', '--collection', '--kind', '--tags', '--mode', '--id', '--bvid'].includes(raw)) {
      const value = String(args[i + 1] ?? '').trim();
      if (!value || value.startsWith('--')) return argError(`${raw} 后面要跟值`);
      if (raw === '--q') out.q = value;
      else if (raw === '--tag') out.tag = value;
      else if (raw === '--collection') out.collection = value;
      else if (raw === '--kind') out.kind = value;
      else if (raw === '--tags') out.tags = value;
      else if (raw === '--mode') out.mode = value;
      else if (raw === '--id') out.id = value;
      else out.positionals.push(value); // --bvid 当 add-watch 的参数
      i += 1;
      continue;
    }
    if (raw.startsWith('--')) {
      out.unknown.push(raw);
      return argError(`未知参数：${raw}`);
    }
    rawPositionals.push(raw);
  }
  if (rawPositionals.length && ACTIONS.has(rawPositionals[0])) {
    out.action = rawPositionals.shift();
    if (out.action === 'create-collection') out.action = 'collection';
  }
  out.positionals = rawPositionals;
  return { ok: true, ...out };
}

function durationText(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function formatItem(item) {
  const kind = item.kind === 'local' ? '本地' : 'B站';
  const parts = [`- [${kind}] ${item.title || item.bvid || item.file || item.id}（${durationText(item.durationSec)}）`];
  if (item.tags?.length) parts.push(`标签: ${item.tags.join('/')}`);
  if (item.collections?.length) parts.push(`合集: ${item.collections.join(',')}`);
  if (item.missingAt) parts.push('⚠ 文件缺失');
  parts.push(`id=${item.id}`);
  return parts.join(' · ');
}

function formatList(result) {
  const lines = [`片库: ${result.filtered}/${result.total} 条`];
  if (!result.items.length) lines.push('（片库还是空的：先 library scan，或 library add-watch <BV>）');
  for (const item of result.items) lines.push(formatItem(item));
  if (result.collections?.length) lines.push(`合集: ${result.collections.map((c) => `${c.name}(${c.items.length})`).join(' / ')}`);
  return lines.join('\n');
}

const EXIT = Object.freeze({ LIBRARY_ID: 2, LIBRARY_NOT_FOUND: 4, LIBRARY_COLLECTION: 4, LIBRARY_PATH: 4, LIBRARY_FILE: 4 });

/**
 * 跑一次 library 命令（测试可注入 build）。返回 `{ok, exitCode, text, errors, result}`。
 */
export async function runLibraryCli({ argv = [], emit = null } = {}) {
  const text = [];
  const out = (line) => {
    text.push(String(line));
    if (typeof emit === 'function') {
      try { emit(String(line)); } catch {}
    }
  };
  const parsed = parseLibraryArgs(argv);
  if (!parsed.ok) {
    return { ok: false, exitCode: 2, text, errors: [`${parsed.code}: ${parsed.error}`], code: parsed.code, hint: parsed.hint };
  }
  const json = parsed.json;
  const finish = (result, human) => {
    if (!result?.ok) {
      if (json) out(JSON.stringify(result, null, 2));
      return {
        ok: false,
        exitCode: EXIT[result?.code] ?? 1,
        text,
        errors: [`${result?.code || 'LIBRARY_FAILED'}: ${result?.error || '片库操作失败'}`],
        code: result?.code,
        hint: result?.hint,
      };
    }
    if (json) out(JSON.stringify(result, null, 2));
    else out(typeof human === 'function' ? human(result) : String(human ?? ''));
    return { ok: true, exitCode: 0, text, errors: [], result };
  };

  try {
    if (parsed.action === 'legacy') {
      const list = listLocalVideos({ ffmpeg: ffmpegPath() || '' });
      if (json) { out(JSON.stringify(list, null, 2)); return { ok: list.ok, exitCode: list.ok ? 0 : 3, text, errors: list.ok ? [] : [`${list.code}: ${list.error}`], result: list }; }
      if (!list.ok) return { ok: false, exitCode: 3, text, errors: [`${list.code}: ${list.error}`] };
      out(`本地视频目录: ${list.root}`);
      if (!list.items.length) out(list.missing ? '（目录不存在：把视频放进这个目录，或先建目录）' : '（这个目录里还没有支持格式的视频）');
      else {
        out(`本地视频: ${list.items.length} 个${list.truncated ? '（只列前 200 个）' : ''}`);
        for (const item of list.items) out(`- ${item.name}（${(item.size / 1024 / 1024).toFixed(1)} MB，${item.probeError ? '时长读不出' : durationText(item.duration)}）`);
      }
      return { ok: true, exitCode: 0, text, errors: [], result: list };
    }
    if (parsed.action === 'list') {
      return finish(searchLibrary({ q: parsed.q, tag: parsed.tag, collection: parsed.collection, kind: parsed.kind }), formatList);
    }
    if (parsed.action === 'search') {
      const q = parsed.q || parsed.positionals.join(' ');
      if (!q) return { ok: false, exitCode: 2, text, errors: ['LIBRARY_ID: 缺少搜索词'] };
      return finish(searchLibrary({ q, tag: parsed.tag, collection: parsed.collection, kind: parsed.kind }), formatList);
    }
    if (parsed.action === 'scan') {
      return finish(scanLocal({ ffmpeg: ffmpegPath() || '' }), (result) => {
        const lines = [`扫描完成：videos/ 找到 ${result.found} 个，新增 ${result.added}，缺失 ${result.missing}，片库共 ${result.total} 条`];
        for (const warning of result.warnings || []) lines.push(`（${warning}）`);
        return lines.join('\n');
      });
    }
    if (parsed.action === 'add-watch') {
      const bvid = parsed.positionals[0] || parsed.id;
      if (!bvid) return { ok: false, exitCode: 2, text, errors: ['LIBRARY_ID: 缺少 BV 号'] };
      return finish(addFromWatch(bvid), (result) => `${result.added ? '已收进片库' : '已在片库，更新了元数据'}：${result.item.title || result.item.bvid}（id=${result.item.id}）`);
    }
    if (parsed.action === 'tag') {
      const id = parsed.id || parsed.positionals.shift();
      const tags = parsed.tags || parsed.positionals.join(',');
      if (!id || !tags) return { ok: false, exitCode: 2, text, errors: ['LIBRARY_ID: 用法 library tag <id> --tags a,b'] };
      return finish(tagLibraryItem(id, tags, { mode: parsed.mode }), (result) => `标签已更新：${result.item.id} → ${result.tags.join('/') || '（空）'}`);
    }
    if (parsed.action === 'collect') {
      const id = parsed.id || parsed.positionals.shift();
      const collection = parsed.collection || parsed.positionals.shift();
      if (!id || !collection) return { ok: false, exitCode: 2, text, errors: ['LIBRARY_ID: 用法 library collect <id> <合集 id|名字>'] };
      return finish(collectLibraryItem(id, collection), (result) => `已加入合集「${result.collection.name}」：${result.item.title || result.item.id}`);
    }
    if (parsed.action === 'collection') {
      const name = parsed.positionals.join(' ') || parsed.collection;
      if (!name) return { ok: false, exitCode: 2, text, errors: ['LIBRARY_COLLECTION: 缺少合集名'] };
      return finish(createLibraryCollection(name), (result) => `${result.duplicate ? '合集已存在' : '已建合集'}：${result.collection.name}（id=${result.collection.id}）`);
    }
    if (parsed.action === 'remove') {
      const id = parsed.id || parsed.positionals[0];
      if (!id) return { ok: false, exitCode: 2, text, errors: ['LIBRARY_ID: 缺少 id'] };
      return finish(removeLibraryItem(id), (result) => `已删除到回收站（${result.trash === 'file' ? '文件' : '元数据'}）：${result.removed.title || result.removed.id}\n→ ${result.movedTo}`);
    }
    if (parsed.action === 'stats') {
      return finish(libraryStats(), (result) => `片库：${result.total} 条（本地 ${result.local} / B站 ${result.bili}）；缺文件 ${result.missing}；标签 ${result.tags} 个；合集 ${result.collections} 个；上次扫描 ${result.scans.lastAt ? new Date(result.scans.lastAt).toISOString() : '从未'}`);
    }
    return { ok: false, exitCode: 2, text, errors: [`未知动作：${parsed.action}`] };
  } catch (error) {
    const code = String(error?.code || 'LIBRARY_WRITE');
    return { ok: false, exitCode: EXIT[code] ?? 1, text, errors: [`${code}: ${String(error?.message ?? error).slice(0, 300)}`], code };
  }
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const result = await runLibraryCli({ argv: process.argv.slice(2), emit: (line) => console.log(line) });
  for (const error of result.errors || []) console.error(error);
  process.exit(result.exitCode ?? (result.ok ? 0 : 1));
}
