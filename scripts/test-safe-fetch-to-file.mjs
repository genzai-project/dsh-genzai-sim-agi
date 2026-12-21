// S6/NF-1 回归：语音包下载必须走 SSRF 硬化 + 流式落盘；失败不留目标文件；
// 跨地址重试不能把两次响应的字节拼进同一个文件（NF-1）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { safeFetchToFile, downloadToFile } from '../src/safe-fetch.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-safe-fetch-'));
const target = path.join(dir, 'pack.zip');

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}
function closeServer(server) {
  return new Promise((resolve) => {
    try { server.closeAllConnections?.(); } catch {}
    server.close(() => resolve());
  });
}
function cleanupFiles() {
  for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { force: true, recursive: true });
}
function leftoverParts() {
  return fs.readdirSync(dir).filter((name) => name.includes('.part-'));
}

try {
  // 1) 内网/非 http 地址一律拒绝，且失败后不留目标文件（SSRF 闸门）。
  for (const url of [
    'http://127.0.0.1:1/x.zip',
    'http://localhost:3100/x.zip',
    'http://[::1]:3000/x.zip',
    'file:///C:/Windows/win.ini',
    'ftp://example.com/x.zip',
  ]) {
    await assert.rejects(safeFetchToFile(url, target, { maxBytes: 1024 }), (error) => {
      assert.ok(error instanceof Error);
      return true;
    }, `内网/非 http 地址必须被拒绝：${url}`);
    assert.equal(fs.existsSync(target), false, `失败后不得留下目标文件：${url}`);
  }
  await assert.rejects(safeFetchToFile('https://example.com/x.zip', target, { maxBytes: 0 }),
    /maxBytes 必须为正整数/);

  // 2) 成功下载：字节正确、无 .part 残留。
  {
    const payload = Buffer.from('safe-fetch-to-file-ok');
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length), 'content-type': 'application/zip' });
      res.end(payload);
    });
    try {
      const result = await downloadToFile({
        url: new URL(`http://127.0.0.1:${port}/pack.zip`),
        addresses: ['127.0.0.1'],
        filePath: target,
        maxBytes: 1024,
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.bytes, payload.length);
      assert.deepEqual(fs.readFileSync(target), payload, '落盘内容必须与响应完全一致');
      assert.deepEqual(leftoverParts(), [], '成功后不得留下 .part 临时文件');
    } finally {
      await closeServer(server);
      cleanupFiles();
    }
  }

  // 3) 下载中途断流：不留目标文件、不留 .part（NF-1 的失败清理路径）。
  {
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write(Buffer.alloc(10, 0x41));
      setTimeout(() => { try { res.destroy(); } catch {} }, 10);
    });
    try {
      await assert.rejects(downloadToFile({
        url: new URL(`http://127.0.0.1:${port}/pack.zip`),
        addresses: ['127.0.0.1'],
        filePath: target,
        maxBytes: 1024,
      }));
      assert.equal(fs.existsSync(target), false, '中途失败不得留下目标文件');
      assert.deepEqual(leftoverParts(), [], '中途失败必须清掉 .part 临时文件');
    } finally {
      await closeServer(server);
      cleanupFiles();
    }
  }

  // 4) 跨地址重试回归（NF-1）：第一次只写 5 字节就断，第二次完整成功。
  //    旧实现复用同一个 fd，最终文件会是 5+payload 字节；新实现只保留成功那次。
  {
    const payload = Buffer.from('GOOD');
    let requestCount = 0;
    const { server, port } = await listen((req, res) => {
      requestCount += 1;
      if (requestCount === 1) {
        res.writeHead(200, { 'content-length': '9' });
        res.write(Buffer.alloc(5, 0x42));
        setTimeout(() => { try { res.destroy(); } catch {} }, 10);
        return;
      }
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
    });
    try {
      const result = await downloadToFile({
        url: new URL(`http://127.0.0.1:${port}/pack.zip`),
        // 同一个地址试两次：模拟「第一个地址断流后换地址重试」的循环。
        addresses: ['127.0.0.1', '127.0.0.1'],
        filePath: target,
        maxBytes: 1024,
      });
      assert.equal(requestCount, 2, '第一次断流后必须重试第二次');
      assert.equal(result.bytes, payload.length);
      assert.deepEqual(fs.readFileSync(target), payload, '最终文件只能包含成功那次的字节（不得拼接）');
      assert.deepEqual(leftoverParts(), [], '失败 attempt 的临时文件必须清理');
    } finally {
      await closeServer(server);
      cleanupFiles();
    }
  }

  // 5) 超过 maxBytes：中止、不落目标、不留临时文件。
  {
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { 'content-length': '10' });
      res.end(Buffer.alloc(10, 0x43));
    });
    try {
      await assert.rejects(downloadToFile({
        url: new URL(`http://127.0.0.1:${port}/pack.zip`),
        addresses: ['127.0.0.1'],
        filePath: target,
        maxBytes: 5,
      }), /大小限制/);
      assert.equal(fs.existsSync(target), false, '超限时不得留下目标文件');
      assert.deepEqual(leftoverParts(), [], '超限时必须清掉 .part 临时文件');
    } finally {
      await closeServer(server);
      cleanupFiles();
    }
  }

  // 6) NF-8：下载进度接 attempt 已收字节（有 content-length 时 bytes/total 单调递增）。
  {
    const payload = Buffer.alloc(64, 0x44);
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.write(payload.subarray(0, 32));
      setTimeout(() => res.end(payload.subarray(32)), 30);
    });
    try {
      const progress = [];
      const result = await downloadToFile({
        url: new URL(`http://127.0.0.1:${port}/pack.zip`),
        addresses: ['127.0.0.1'],
        filePath: target,
        maxBytes: 1024,
        attemptTimeoutMs: 1000,
        idleTimeoutMs: 200,
        timeoutMs: 5000,
        onProgress: (p) => progress.push(p),
      });
      assert.equal(result.bytes, payload.length);
      assert.deepEqual(fs.readFileSync(target), payload);
      assert.ok(progress.length >= 2, '下载过程中必须回传进度');
      assert.equal(progress[0].bytes, 0, '响应头到达时先报 0/total');
      assert.equal(progress[0].total, payload.length, 'total 来自 content-length');
      const last = progress.at(-1);
      assert.equal(last.bytes, payload.length, '最后一条进度应等于总字节数');
      assert.equal(last.total, payload.length);
    } finally {
      await closeServer(server);
      cleanupFiles();
    }
  }

  // 7) NF-8：慢链路滴流不会被「首字节预算」误杀（空闲超时会随数据续命）。
  {
    const payload = Buffer.from('drip');
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length) });
      let i = 0;
      const tick = setInterval(() => {
        if (i >= payload.length) { clearInterval(tick); res.end(); return; }
        res.write(payload.subarray(i, i + 1));
        i += 1;
      }, 40);
      res.on('close', () => clearInterval(tick));
    });
    try {
      const result = await downloadToFile({
        url: new URL(`http://127.0.0.1:${port}/pack.zip`),
        addresses: ['127.0.0.1'],
        filePath: target,
        maxBytes: 1024,
        attemptTimeoutMs: 1000,
        idleTimeoutMs: 150,
        timeoutMs: 5000,
      });
      assert.equal(result.bytes, payload.length, '有进度时 150ms 空闲超时不能误杀');
      assert.deepEqual(fs.readFileSync(target), payload);
    } finally {
      await closeServer(server);
      cleanupFiles();
    }
  }

  // 8) NF-8：中途停滞超过空闲超时 → 中止、不留目标/临时文件。
  {
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write(Buffer.alloc(3, 0x45));
      // 之后不再写、也不 end：模拟卡死。
    });
    try {
      const startedAt = Date.now();
      await assert.rejects(downloadToFile({
        url: new URL(`http://127.0.0.1:${port}/pack.zip`),
        addresses: ['127.0.0.1'],
        filePath: target,
        maxBytes: 1024,
        attemptTimeoutMs: 1000,
        idleTimeoutMs: 150,
        timeoutMs: 5000,
      }), /超时/);
      assert.ok(Date.now() - startedAt < 2000, '空闲超时应及时中止');
      assert.equal(fs.existsSync(target), false, '停滞失败不得留下目标文件');
      assert.deepEqual(leftoverParts(), [], '停滞失败必须清掉 .part 临时文件');
    } finally {
      await closeServer(server);
      cleanupFiles();
    }
  }

  // 9) NF-8：首字节超时（服务器不响应）也要快速失败并清理。
  {
    const { server, port } = await listen(() => { /* 永不响应 */ });
    try {
      const startedAt = Date.now();
      await assert.rejects(downloadToFile({
        url: new URL(`http://127.0.0.1:${port}/pack.zip`),
        addresses: ['127.0.0.1'],
        filePath: target,
        maxBytes: 1024,
        attemptTimeoutMs: 150,
        idleTimeoutMs: 1000,
        timeoutMs: 5000,
      }), /超时/);
      assert.ok(Date.now() - startedAt < 1500, '首字节超时不应等满总预算');
      assert.equal(fs.existsSync(target), false);
      assert.deepEqual(leftoverParts(), []);
    } finally {
      await closeServer(server);
      cleanupFiles();
    }
  }

  // 10) 2026-11-12：语音包的网盘/在线下载链路已整体删除，safeFetchToFile 不再被它引用。
  //     这里只钉住「删除后没有偷偷退回原生 fetch 做下载」；通用安全抓取测试仍由本文件覆盖。
  const source = fs.readFileSync('src/voice-packs.js', 'utf8');
  assert.equal(/fetchToLocal|safeFetchToFile|codeload\.github\.com/.test(source), false,
    '语音包下载链路必须已删除（不能再出现下载实现）');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('safe-fetch-to-file tests OK');
