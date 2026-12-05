/**
 * 三路判定：两端内容不同时，靠「上一轮两端一致时的内容指纹」区分
 *   · 只有一侧改过 → NEWER_WINS（旧的一侧只是落后），不产生冲突
 *   · 两侧各自改过 → 真分叉，必须归档（DESIGN §2.4），且冲突事件要抛出去
 *
 * 之前的实现只在 mtime **完全相等**时才判冲突，差 1ms 就静默覆盖一份修改。
 */
import { describe, it, expect } from 'vitest';
import { SyncPair } from '../src/sync-pair';
import { MockFS } from './helpers/mock-fs';
import { SyncDirection } from '../src/types';

const ROOT = '/';
const FILE = '/cfg/x.json';

async function bootstrapped(): Promise<{ pair: SyncPair; src: MockFS; tgt: MockFS }> {
  const src = new MockFS({ [FILE]: '{"v":"base"}' });
  const tgt = new MockFS();
  const pair = new SyncPair(src, tgt, { direction: SyncDirection.BiDirectional }, ROOT);
  // 第一轮：把 base 内容同步到两端，建立基线。
  await pair.sync();
  expect(src.getContent(FILE)).toBe('{"v":"base"}');
  expect(tgt.getContent(FILE)).toBe('{"v":"base"}');
  return { pair, src, tgt };
}

describe('三路判定', () => {
  it('只有一侧改过：直接覆盖，不产生冲突', async () => {
    const { pair, src, tgt } = await bootstrapped();
    await tgt.writeFile(FILE, '{"v":"target-only","n":1}');

    const r = await pair.sync();

    expect(r.conflicts).toHaveLength(0);
    expect(src.getContent(FILE)).toBe('{"v":"target-only","n":1}');
  });

  it('两侧各自改过：产生冲突并抛出 conflict 事件', async () => {
    const { pair, src, tgt } = await bootstrapped();
    await src.writeFile(FILE, '{"v":"mine"}');
    await tgt.writeFile(FILE, '{"v":"theirs-with-longer"}');

    const events: any[] = [];
    pair.on('conflict', (e) => events.push(e));

    const r = await pair.sync();

    expect(r.conflicts, '两端都改过必须归档，不能静默覆盖').toHaveLength(1);
    expect(r.conflicts[0].path).toBe(FILE);
    expect([r.conflicts[0].sourceContent, r.conflicts[0].targetContent].sort()).toEqual(
      ['{"v":"mine"}', '{"v":"theirs-with-longer"}'].sort(),
    );
    // 上层（config）只靠事件归档，不 emit 就等于丢一份内容。
    expect(events, 'conflict 必须作为事件抛出').toHaveLength(1);
    expect(events[0].conflict.path).toBe(FILE);
  });

  it('同长度不同内容也算分叉（size 相同不能漏判）', async () => {
    const { pair, src, tgt } = await bootstrapped();
    await src.writeFile(FILE, '{"v":"AAAA"}');
    await tgt.writeFile(FILE, '{"v":"BBBB"}');

    const r = await pair.sync();
    expect(r.conflicts, '长度相同、内容不同也必须判为分叉').toHaveLength(1);
  });

  it('没有基线（首轮就两端不同）不凭空判冲突，仍按较新者覆盖', async () => {
    const src = new MockFS({ [FILE]: '{"v":"left"}' });
    src.setMtime(FILE, 1000);
    const tgt = new MockFS({ [FILE]: '{"v":"right-longer"}' });
    tgt.setMtime(FILE, 2000);

    const pair = new SyncPair(src, tgt, { direction: SyncDirection.BiDirectional }, ROOT);
    const r = await pair.sync();

    expect(r.conflicts).toHaveLength(0);
    expect(src.getContent(FILE)).toBe('{"v":"right-longer"}');
  });

  it('冲突解决后重建基线：同一份内容不会反复报冲突', async () => {
    const { pair, src, tgt } = await bootstrapped();
    await src.writeFile(FILE, '{"v":"one"}');
    await tgt.writeFile(FILE, '{"v":"two-longer"}');
    const r1 = await pair.sync();
    expect(r1.conflicts).toHaveLength(1);

    // 两端已被写成同一个解决结果；再同步一轮不该再报冲突。
    expect(src.getContent(FILE)).toBe(tgt.getContent(FILE));
    const r2 = await pair.sync();
    expect(r2.conflicts).toHaveLength(0);
  });
});