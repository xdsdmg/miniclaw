import { parsePersistentFrame } from '../../src/sandbox/bubblewrap.js';

/**
 * persistent 沙箱输出分帧协议的单元测试（纯函数，不依赖 bwrap）。
 *
 * 帧格式：`__MCL_END__:<exit>\n` + `<base64 正文>\n`
 */

/** 构造一帧：帧头行 + base64 正文行 */
function makeFrame(exitCode: number, body: Buffer): Buffer {
  const header = Buffer.from(`__MCL_END__:${exitCode}\n`);
  const payload = Buffer.from(body.toString('base64'));
  return Buffer.concat([header, payload, Buffer.from('\n')]);
}

describe('parsePersistentFrame', () => {
  it('解析完整一帧', () => {
    const buf = makeFrame(0, Buffer.from('hello\n'));
    const r = parsePersistentFrame(buf, 1024);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.frame.output).toBe('hello\n');
    expect(r.frame.exitCode).toBe(0);
    expect(r.frame.truncated).toBe(false);
    expect(r.consumed).toBe(buf.length);
  });

  it('解析空正文帧', () => {
    const r = parsePersistentFrame(makeFrame(0, Buffer.alloc(0)), 1024);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.frame.output).toBe('');
    expect(r.frame.exitCode).toBe(0);
  });

  it('半帧（无结尾换行）返回 incomplete', () => {
    const r = parsePersistentFrame(Buffer.from('__MCL_END__:0\nabc'), 1024);
    expect(r).toEqual({ ok: false, reason: 'incomplete' });
  });

  it('半帧（仅帧头，缺正文）返回 incomplete', () => {
    const r = parsePersistentFrame(Buffer.from('__MCL_END__:0\n'), 1024);
    expect(r).toEqual({ ok: false, reason: 'incomplete' });
  });

  it('一个 Buffer 内多帧可依次解出', () => {
    const combined = Buffer.concat([
      makeFrame(0, Buffer.from('a')),
      makeFrame(1, Buffer.from('b')),
    ]);
    const r1 = parsePersistentFrame(combined, 1024);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.frame.output).toBe('a');

    const r2 = parsePersistentFrame(combined.slice(r1.consumed), 1024);
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.frame.output).toBe('b');
    expect(r2.frame.exitCode).toBe(1);
  });

  it('正文解码后含 __MCL_END__ 也不误切（回归问题 #4）', () => {
    const body = Buffer.from("echo '__MCL_END__:99'\n");
    const r = parsePersistentFrame(makeFrame(0, body), 1024);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.frame.output).toContain('__MCL_END__:99');
    expect(r.frame.exitCode).toBe(0);
  });

  it('帧头非行首（前缀干扰）返回 incomplete', () => {
    const r = parsePersistentFrame(Buffer.from('x__MCL_END__:0\nbody\n'), 1024);
    expect(r).toEqual({ ok: false, reason: 'incomplete' });
  });

  it('帧头退出码非数字返回 protocol-error', () => {
    const r = parsePersistentFrame(Buffer.from('__MCL_END__:abc\nbody\n'), 1024);
    expect(r).toEqual({ ok: false, reason: 'protocol-error' });
  });

  it('正文解码后超过 maxOutputBytes 时精确截断', () => {
    const body = Buffer.from('a'.repeat(100));
    const r = parsePersistentFrame(makeFrame(0, body), 10);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.frame.output.length).toBe(10);
    expect(r.frame.truncated).toBe(true);
  });

  it('NUL 字节正文被正确解码（字节边界精确）', () => {
    const body = Buffer.from([0x68, 0x00, 0x69]); // "h\0i"
    const r = parsePersistentFrame(makeFrame(0, body), 1024);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.frame.output).toBe('h\u0000i');
    expect(r.consumed).toBe(makeFrame(0, body).length);
  });

  it('帧头前有行首换行时仍能切帧（垃圾前缀随帧消费）', () => {
    const buf = Buffer.concat([Buffer.from('\n'), makeFrame(0, Buffer.from('ok'))]);
    const r = parsePersistentFrame(buf, 1024);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.frame.output).toBe('ok');
    expect(r.consumed).toBe(buf.length);
  });
});
