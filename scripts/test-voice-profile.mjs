#!/usr/bin/env node
// @domain work
// @fast
/**
 * P80-S4「她的声音」音色档案离线测试（临时数据根，零真实 data/、零 Mirli、零外网）：
 *  - 路径：角色 id 越界/`..`/分隔符拒绝；档案里只存相对引用，任何返回/错误不带绝对路径；
 *  - 参考音频：≤10MB、≤60 秒、只认 WAV/MP3 文件头（不看扩展名）；超限/坏文件/超长明确失败；
 *  - 生命周期：保存 → 替换（旧的进回收站）→ 删除（走回收）→ 恢复；档案四态（configured/missing/reference-missing/invalid）；
 *  - 绑定：克隆音色 id 写回档案，换参考音频后自动失效；
 *  - 路由：GET/POST/DELETE /voice/profile 仅主人、错误带 code/hint、上传 base64、受控 path、越界拒绝。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function eq(a, b, label) { ok(a === b, label, `(got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }
function tempDir(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s4-${tag}-`)); if (!path.basename(d).startsWith('genzai-')) throw new Error('tmp'); return d; }
function rmTemp(d) { try { if (d && path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } }

function makeWav(durationMs = 1200, sampleRate = 24000, channels = 1) {
  const frames = Math.round((sampleRate * durationMs) / 1000);
  const data = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames; i += 1) {
    const v = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 220) * 6000);
    for (let c = 0; c < channels; c += 1) data.writeInt16LE(v, (i * channels + c) * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii'); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * channels * 2, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii'); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** 造一段“看起来像 MP3”的字节：可选 ID3v2 头 + MPEG1 Layer III 帧头（128kbps / 44.1kHz），其余填 0。 */
function makeMp3(audioBytes = 80000, { withId3 = true } = {}) {
  const head = Buffer.alloc(4);
  head[0] = 0xff; head[1] = 0xfb; head[2] = 0x90; head[3] = 0x00; // 0xFB=MPEG1 L3 no CRC；0x90=bitrate idx 9 / 44100
  const body = Buffer.alloc(audioBytes);
  head.copy(body, 0);
  if (!withId3) return body;
  const id3 = Buffer.alloc(10 + 32);
  id3.write('ID3', 0, 'ascii'); id3[3] = 4; id3[4] = 0; id3[5] = 0;
  id3[6] = 0; id3[7] = 0; id3[8] = 0; id3[9] = 32; // syncsafe size = 32
  return Buffer.concat([id3, body]);
}

try {
  const vp = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-profile.js');
  const { createVoiceProfileHandler } = await import('../plugins/dsh-genzai-sim-agi/lib/routes/voice-profile.js');

  console.log('## 1. 角色 id 与路径：越界一律拒绝，绝不写到数据根外面');
  {
    for (const bad of ['..', '.', 'a/b', 'a\\b', 'C:win', '../etc', '', '  ', 'x'.repeat(65)]) {
      const r = vp.validateCharacterId(bad);
      ok(r.ok === false, `角色 id 拒绝：${JSON.stringify(bad)}`);
    }
    ok(vp.validateCharacterId('genzai_1').ok && vp.validateCharacterId('a.b-c').ok, '正常角色 id 允许（字母数字 . _ -）');
    const dataHome = tempDir('path');
    let threw = null;
    try { vp.voiceProfilePaths({ dataHome, characterId: '../evil' }); } catch (e) { threw = e; }
    ok(threw && threw.code === 'VOICE_PROFILE_INVALID_ID', '派生路径时越界 id 直接抛 VOICE_PROFILE_INVALID_ID');
    const paths = vp.voiceProfilePaths({ dataHome, characterId: 'genzai_1' });
    ok(paths.profileFile === path.join(dataHome, 'characters', 'genzai_1', 'voice-profile.json'), '档案路径在 <DATA_HOME>/characters/<id>/voice-profile.json');
    ok(paths.voiceDir === path.join(dataHome, 'characters', 'genzai_1', 'voice'), '参考音频目录在 <id>/voice/');
    rmTemp(dataHome);
  }

  console.log('## 2. 参考音频：WAV/MP3 文件头、≤10MB、≤60 秒');
  {
    const wav = makeWav(1500);
    const p1 = vp.probeReferenceAudio(wav);
    ok(p1.ok && p1.format === 'wav' && p1.durationMs === 1500 && p1.estimated === false, 'WAV：时长/格式精确（非估算）');
    const mp3 = makeMp3(80000);
    const p2 = vp.probeReferenceAudio(mp3);
    ok(p2.ok && p2.format === 'mp3' && p2.estimated === true && p2.durationMs > 4000 && p2.durationMs < 6000, 'MP3：跳过 ID3 读帧头估算时长（≈5 秒）', JSON.stringify(p2));
    const mp3NoId3 = vp.probeReferenceAudio(makeMp3(80000, { withId3: false }));
    ok(mp3NoId3.ok && mp3NoId3.format === 'mp3', 'MP3：无 ID3 也能认');
    const garbage = Buffer.concat([Buffer.from('this is definitely not audio '), Buffer.alloc(200)]);
    const p3 = vp.probeReferenceAudio(garbage);
    ok(!p3.ok && p3.error.code === 'VOICE_PROFILE_FORMAT', '非 WAV/MP3 → VOICE_PROFILE_FORMAT');
    const big = Buffer.concat([makeWav(1000).subarray(0, 44), Buffer.alloc(vp.VOICE_REF_MAX_BYTES + 1024)]);
    const p4 = vp.probeReferenceAudio(big);
    ok(!p4.ok && p4.error.code === 'VOICE_PROFILE_TOO_LARGE', '>10MB → VOICE_PROFILE_TOO_LARGE');
    const long = makeWav(61000, 8000, 1);
    ok(long.length < vp.VOICE_REF_MAX_BYTES, '超长样例本身在 10MB 内（只测时长）');
    const p5 = vp.probeReferenceAudio(long);
    ok(!p5.ok && p5.error.code === 'VOICE_PROFILE_TOO_LONG', '61 秒 → VOICE_PROFILE_TOO_LONG', JSON.stringify(p5.error || {}));
    const p6 = vp.probeReferenceAudio(makeWav(60000, 8000, 1));
    ok(p6.ok && p6.durationMs === 60000, '恰好 60 秒允许');
    const p7 = vp.probeReferenceAudio(Buffer.alloc(10));
    ok(!p7.ok && p7.error.code === 'VOICE_PROFILE_BAD_AUDIO', '太小 → VOICE_PROFILE_BAD_AUDIO');
  }

  console.log('## 3. 保存：只存相对引用、不覆盖、不写绝对路径');
  {
    const dataHome = tempDir('save');
    const wav = makeWav(1200, 24000, 1);
    const saved = vp.saveVoiceReference({ dataHome, characterId: 'genzai_1', buffer: wav, referenceText: '这是我的声音。' });
    ok(saved.ok && saved.profile.state === 'configured', '保存成功 → configured');
    const profileFile = path.join(dataHome, 'characters', 'genzai_1', 'voice-profile.json');
    const raw = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    ok(/^voice\/ref-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}\.wav$/.test(raw.referenceFile), '档案里 referenceFile 是 voice/ref-<时间>-<随机>.wav 相对引用', raw.referenceFile);
    ok(!/[A-Za-z]:[\\/]/.test(JSON.stringify(raw)) && !JSON.stringify(raw).includes(dataHome), '档案 JSON 里没有绝对路径');
    const abs = path.join(dataHome, 'characters', 'genzai_1', raw.referenceFile);
    ok(fs.existsSync(abs) && fs.statSync(abs).size === wav.length, '参考音频真的复制进 <id>/voice/');
    ok(raw.referenceBytes === wav.length && raw.referenceDurationMs === 1200 && /^[0-9a-f]{64}$/.test(raw.referenceSha256), '档案记 bytes/durationMs/sha256');
    ok(raw.referenceText === '这是我的声音。' && raw.engine === vp.VOICE_ENGINE, '档案记转写文本与引擎');
    const describe = vp.describeVoiceProfile(vp.readVoiceProfile({ dataHome, characterId: 'genzai_1' }), { includeReferenceText: true });
    ok(!JSON.stringify(describe).includes(dataHome), '对外摘要不含绝对路径');
    ok(describe.referenceText === '这是我的声音。' && describe.durationMs === 1200, '主人面摘要含转写文本/时长');
    const noText = vp.describeVoiceProfile(vp.readVoiceProfile({ dataHome, characterId: 'genzai_1' }));
    ok(!('referenceText' in noText), '能力面摘要不含转写文本');

    // 再存一次 → 旧文件进回收站，新文件是新名字（不覆盖）
    const saved2 = vp.saveVoiceReference({ dataHome, characterId: 'genzai_1', buffer: makeWav(900), referenceText: '第二段。' });
    ok(saved2.ok && saved2.replaced === true && saved2.recycled, '替换：旧参考音频进回收站');
    const raw2 = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    ok(raw2.referenceFile !== raw.referenceFile, '替换后换了文件名（不覆盖旧文件）');
    const recycled = vp.listRecycledReferences({ dataHome, characterId: 'genzai_1' });
    eq(recycled.items.length, 1, '回收站里有 1 个文件');
    ok(!JSON.stringify(recycled).includes(dataHome), '回收站列表不含路径');

    // 恢复：把回收站里那份恢复回来
    const restored = vp.restoreVoiceReference({ dataHome, characterId: 'genzai_1', recycledName: recycled.items[0].name });
    ok(restored.ok && restored.profile.state === 'configured', '从回收站恢复成功');
    eq(vp.listRecycledReferences({ dataHome, characterId: 'genzai_1' }).items.length, 0, '恢复后回收站清空');
    const badRestore = (() => { try { vp.restoreVoiceReference({ dataHome, characterId: 'genzai_1', recycledName: '../x.wav' }); return null; } catch (e) { return e; } })();
    ok(badRestore && badRestore.code === 'VOICE_PROFILE_INVALID_ARGS', '恢复时拒绝越界文件名');
    rmTemp(dataHome);
  }

  console.log('## 4. 档案四态 + 删除（走回收，可恢复）');
  {
    const dataHome = tempDir('states');
    const read = () => vp.readVoiceProfile({ dataHome, characterId: 'genzai_1' });
    eq(read().state, 'missing', '没配过 → missing');
    const saved = vp.saveVoiceReference({ dataHome, characterId: 'genzai_1', buffer: makeWav(800) });
    eq(read().state, 'configured', '保存后 → configured');
    // 参考音频被手工删掉
    ok(saved.ok === true, '保存返回 ok');
    const rawProfile = JSON.parse(fs.readFileSync(path.join(dataHome, 'characters', 'genzai_1', 'voice-profile.json'), 'utf8'));
    fs.rmSync(path.join(dataHome, 'characters', 'genzai_1', rawProfile.referenceFile), { force: true });
    eq(read().state, 'reference-missing', '参考音频丢了 → reference-missing');
    const resolveMissing = vp.resolveVoiceReference({ dataHome, characterId: 'genzai_1' });
    ok(!resolveMissing.ok && resolveMissing.code === 'VOICE_PROFILE_REFERENCE_MISSING', 'resolveVoiceReference 明确 reference-missing');
    // 档案 JSON 坏掉
    fs.writeFileSync(path.join(dataHome, 'characters', 'genzai_1', 'voice-profile.json'), '{ broken json', 'utf8');
    eq(read().state, 'invalid', '坏 JSON → invalid');
    ok(!vp.resolveVoiceReference({ dataHome, characterId: 'genzai_1' }).ok, '坏档案时说话解析失败（不静默）');
    // 重新存 + 删除
    vp.saveVoiceReference({ dataHome, characterId: 'genzai_1', buffer: makeWav(900) });
    const removed = vp.deleteVoiceReference({ dataHome, characterId: 'genzai_1' });
    ok(removed.ok && Boolean(removed.recycled), '删除：参考音频进回收站');
    eq(read().state, 'missing', '删除后 → missing');
    eq(vp.listRecycledReferences({ dataHome, characterId: 'genzai_1' }).items.length, 1, '删除后回收站里有 1 份（可恢复）');
    const removedAgain = vp.deleteVoiceReference({ dataHome, characterId: 'genzai_1' });
    ok(removedAgain.ok && !removedAgain.recycled, '重复删除幂等（没有档案也不报错）');
    const missingResolve = vp.resolveVoiceReference({ dataHome, characterId: 'genzai_1' });
    ok(!missingResolve.ok && missingResolve.code === 'VOICE_PROFILE_MISSING', '无档案 → VOICE_PROFILE_MISSING');
    ok(/她的声音|参考音频/.test(missingResolve.hint), '无档案 hint 指向「她的声音」');
    rmTemp(dataHome);
  }

  console.log('## 5. 克隆音色绑定：写回档案、换参考音频后失效');
  {
    const dataHome = tempDir('bind');
    vp.saveVoiceReference({ dataHome, characterId: 'genzai_1', buffer: makeWav(700) });
    const attached = vp.attachMirliVoice({ dataHome, characterId: 'genzai_1', voiceId: 'voice_abc' });
    ok(attached.ok && vp.readVoiceProfile({ dataHome, characterId: 'genzai_1' }).profile.mirliVoiceId === 'voice_abc', '绑定 voice id 写回档案');
    ok(vp.resolveVoiceReference({ dataHome, characterId: 'genzai_1' }).mirliVoiceId === 'voice_abc', 'resolveVoiceReference 回传缓存的 voice id');
    vp.saveVoiceReference({ dataHome, characterId: 'genzai_1', buffer: makeWav(800) });
    eq(vp.readVoiceProfile({ dataHome, characterId: 'genzai_1' }).profile.mirliVoiceId, '', '换参考音频后旧克隆音色失效（清空缓存）');
    const noProfile = (() => { try { vp.attachMirliVoice({ dataHome, characterId: 'nobody', voiceId: 'x' }); return null; } catch (e) { return e; } })();
    ok(noProfile && noProfile.code === 'VOICE_PROFILE_NOT_FOUND', '没有档案时绑定明确失败');
    rmTemp(dataHome);
  }

  console.log('## 6. 路由 /voice/profile：仅主人、base64 上传、受控 path、错误带 code/hint');
  {
    const dataHome = tempDir('route');
    const workspace = tempDir('ws');
    fs.mkdirSync(path.join(workspace, 'materials'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'materials', 'ref.wav'), makeWav(1000));

    function makeReq({ method = 'GET', headers = {}, body = '' }) {
      return {
        method, headers,
        on(event, cb) {
          if (event === 'data' && body) cb(Buffer.from(String(body)));
          if (event === 'end') cb();
          return this;
        },
        destroy() {},
      };
    }
    function makeRes() {
      const out = { status: 0, body: null };
      out.res = { writeHead(code) { out.status = code; }, end(text) { out.body = JSON.parse(text); } };
      return out;
    }
    const { readBody, json } = await import('../plugins/dsh-genzai-sim-agi/lib/http-guard.js');
    const handler = createVoiceProfileHandler({
      json, readBody, dataHome, workspaceRoot: workspace,
      resolveCharacterId: () => 'genzai_1', now: () => Date.parse('2026-12-22T03:04:05Z'),
    });
    const call = async ({ method = 'GET', body = '', headers = {}, query = '' }) => {
      const res = makeRes();
      await handler(makeReq({ method, headers, body }), res.res, new URL(`http://127.0.0.1/api/voice/profile${query}`));
      return res;
    };

    const g0 = await call({ method: 'GET' });
    ok(g0.status === 200 && g0.body.ok === true && g0.body.profile.state === 'missing' && g0.body.characterId === 'genzai_1', 'GET：没有档案时 state=missing', JSON.stringify(g0.body));
    ok(!JSON.stringify(g0.body).includes(dataHome), 'GET 响应不含绝对路径');

    const forbidden = await call({ method: 'GET', headers: { 'x-agent-token': 'role-token' } });
    ok(forbidden.status === 403 && forbidden.body.code === 'CONSOLE_ONLY', '带角色令牌 → 403 CONSOLE_ONLY（仅主人）');

    const badJson = await call({ method: 'POST', body: '{ not json' });
    ok(badJson.status === 400 && badJson.body.code === 'VOICE_PROFILE_BODY', 'POST 坏 JSON → 400 VOICE_PROFILE_BODY');

    const b64 = makeWav(1000, 24000, 1).toString('base64');
    const post = await call({ method: 'POST', body: JSON.stringify({ audioBase64: b64, referenceText: '参考文本' }) });
    ok(post.status === 200 && post.body.ok === true && post.body.profile.state === 'configured', 'POST base64 → 保存成功', JSON.stringify(post.body));
    ok(post.body.profile.durationMs === 1000 && post.body.profile.referenceText === '参考文本', 'POST 返回时长与转写文本（主人面）');
    ok(!JSON.stringify(post.body).includes(dataHome), 'POST 响应不含绝对路径');

    const tooBig = Buffer.concat([Buffer.alloc(44), Buffer.alloc(vp.VOICE_REF_MAX_BYTES + 2048)]);
    const bigPost = await call({ method: 'POST', body: JSON.stringify({ audioBase64: tooBig.toString('base64') }) });
    ok(bigPost.status === 413 && bigPost.body.code === 'VOICE_PROFILE_TOO_LARGE', 'POST 超大 base64 → 413 VOICE_PROFILE_TOO_LARGE');

    const badAudio = await call({ method: 'POST', body: JSON.stringify({ audioBase64: Buffer.from('not audio at all, just text bytes here'.repeat(4)).toString('base64') }) });
    ok(badAudio.status === 400 && badAudio.body.code === 'VOICE_PROFILE_FORMAT', 'POST 非音频 → 400 VOICE_PROFILE_FORMAT');

    const outside = await call({ method: 'POST', body: JSON.stringify({ path: 'C:\\Windows\\win.ini' }) });
    ok(outside.status === 400 && outside.body.code === 'VOICE_PROFILE_PATH_INVALID', 'POST 受控根之外的 path → 400 VOICE_PROFILE_PATH_INVALID');
    ok(!JSON.stringify(outside.body).includes('C:\\Windows'), '越界错误不回显被拒路径', JSON.stringify(outside.body));

    const inside = await call({ method: 'POST', body: JSON.stringify({ path: path.join(workspace, 'materials', 'ref.wav'), referenceText: '工作区素材' }) });
    ok(inside.status === 200 && inside.body.ok === true, 'POST 受控媒体根内的 path → 接受', JSON.stringify(inside.body));

    const del = await call({ method: 'DELETE' });
    ok(del.status === 200 && del.body.ok === true && del.body.state === 'missing' && del.body.recycled === true, 'DELETE → 进回收站并清空档案');
    const gAfter = await call({ method: 'GET' });
    ok(gAfter.status === 200 && gAfter.body.recycled.length === 2, 'GET：回收站里能看到被替换/删除的两份');

    const put = await call({ method: 'PUT' });
    ok(put.status === 405 && put.body.code === 'METHOD_NOT_ALLOWED', 'PUT → 405');

    // 非当前角色：显式 characterId（仍是合法 id）
    const otherJson = JSON.stringify({ audioBase64: b64, characterId: 'genzai_2' });
    const other = await call({ method: 'POST', body: otherJson });
    ok(other.status === 200 && other.body.characterId === 'genzai_2', 'POST 可指定合法角色 id');
    ok(fs.existsSync(path.join(dataHome, 'characters', 'genzai_2', 'voice-profile.json')), '写入的是该角色自己的目录');
    rmTemp(dataHome);
    rmTemp(workspace);
  }

  console.log(`\n${failures === 0 ? '✅' : '❌'} test-voice-profile：${passed} 通过 / ${failures} 失败`);
  process.exit(failures === 0 ? 0 : 1);
} catch (error) {
  console.error('❌ test-voice-profile 异常：', error && (error.stack || error.message || error));
  process.exit(1);
}
