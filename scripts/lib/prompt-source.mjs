// 提示词「源文本」读取（文本型门禁用，不是 gate）：
// P62-R4 起段正文/定义在 src/prompt-segments/；P62-R5 起布局在 src/prompt-segments/layouts.js、
// store/IO 在 src/prompt-modules-store.js，入口在 src/prompt-modules.js。
// 需要 grep 提示词正文的测试统一走这里，避免正文外置后读不到。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SEGMENT_DIR = path.join(ROOT, 'src', 'prompt-segments');

export function readPromptSource() {
  const files = fs.readdirSync(SEGMENT_DIR).filter((name) => name.endsWith('.js')).sort();
  return [
    fs.readFileSync(path.join(ROOT, 'src', 'prompt-modules.js'), 'utf8'),
    ...files.map((name) => fs.readFileSync(path.join(SEGMENT_DIR, name), 'utf8')),
  ].join('\n');
}
