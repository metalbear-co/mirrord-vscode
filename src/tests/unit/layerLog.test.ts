import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { attachedLayerLog, LayerLogTail, LineKind } from '../../layerLog';

/** Compiled to `out/tests/unit`; the files stay in the source tree. */
const TESTDATA = path.join(__dirname, '..', '..', '..', 'src', 'tests', 'unit', 'testdata', 'layerLog');

/** A name the layer gives its log, which the tail reads the process and pid from. */
const LOG_NAME = 'mirrord-layer_20261211_061640_python_pid25036_sf6fc647b99d0915b_lnone';

async function testdata(name: string): Promise<string> {
  // A checkout with `core.autocrlf` has CRLF here; the layer writes LF.
  return (await fs.readFile(path.join(TESTDATA, name), 'utf-8')).replace(/\r\n/g, '\n');
}

/** How the tail shows a layer log line: behind its process, from its time on. */
function shownAs(logLine: string): string {
  return `python[25036] ${logLine.trimEnd().slice(logLine.indexOf(') ') + 2)}`;
}

describe('attachedLayerLog', () => {
  it('finds the log file attach names on stderr, among its log records', async () => {
    assert.equal(
      attachedLayerLog(await testdata('attach-stderr.txt')),
      `C:\\Users\\dev\\AppData\\Local\\Temp\\mirrord\\unsessioned\\${LOG_NAME}`,
    );
  });

  /** The CLI found no file and says where to look: a pattern, which can't be followed. */
  it('follows nothing when attach could only say where to look', async () => {
    assert.equal(attachedLayerLog(await testdata('attach-stderr-no-file.txt')), undefined);
  });

  it('follows nothing with a CLI too old to name the log', async () => {
    assert.equal(attachedLayerLog(await testdata('attach-stderr-old-cli.txt')), undefined);
  });
});

describe('LayerLogTail', () => {
  let folder: string;
  let logPath: string;
  let shown: { line: string, kind: LineKind }[];
  let tail: LayerLogTail;

  beforeEach(async () => {
    folder = await fs.mkdtemp(path.join(os.tmpdir(), 'mirrord-layer-log-test-'));
    logPath = path.join(folder, LOG_NAME);
    shown = [];
    tail = new LayerLogTail(logPath, (line, kind) => shown.push({ line, kind }));
  });

  afterEach(async () => {
    await tail.stop();
    await fs.rm(folder, { recursive: true, force: true });
  });

  it('shows notices, and only notices, from a log whose layer had no MIRRORD_LOG', async () => {
    await fs.writeFile(logPath, await testdata('notices-only.log'));

    await tail.poll();

    assert.deepEqual(shown, [
      { line: 'python[25036] 2026-12-11T09:29:35.497554Z NOTICE mirrord-layer panicked at mirrord/layer-win/src/lib.rs:12:5: the test\'s panic', kind: LineKind.Notice },
      { line: 'python[25036] with a second line', kind: LineKind.Notice },
    ], 'the header says relay=notices, so only the notice and the line continuing it may be shown');
  });

  it('shows every line of a log whose layer had MIRRORD_LOG set', async () => {
    await fs.writeFile(logPath, await testdata('everything.log'));

    await tail.poll();

    assert.deepEqual(shown.map(({ kind }) => kind), [LineKind.Trace, LineKind.Trace, LineKind.Notice],
      'the header says relay=everything, so every line but the header is shown');
    assert.match(shown[1]!.line, /^python\[25036\] 2026-12-11T09:17:49\.376898Z DEBUG /,
      'a line is shown behind its process, from its time on, without the thread id');
  });

  it('shows a line written in two parts only once it is whole', async () => {
    const notice = await testdata('notice.log');
    await fs.writeFile(logPath, notice.slice(0, 40));

    await tail.poll();
    assert.deepEqual(shown, [], 'half a line may be the start of anything, so it waits for its end');

    await fs.appendFile(logPath, notice.slice(40));
    await tail.poll();
    assert.deepEqual(shown, [{ line: shownAs(notice), kind: LineKind.Notice }]);
  });

  it('keeps a character split across two writes whole', async () => {
    const notice = await testdata('notice-non-ascii.log');
    const bytes = Buffer.from(notice, 'utf-8');
    // Inside the two bytes of "é".
    const split = bytes.indexOf(Buffer.from('é', 'utf-8')) + 1;
    await fs.writeFile(logPath, bytes.subarray(0, split));
    await tail.poll();

    await fs.appendFile(logPath, bytes.subarray(split));
    await tail.poll();

    assert.deepEqual(shown.map(({ line }) => line), [shownAs(notice)]);
  });

  it('shows the unfinished last line when the session ends', async () => {
    const notice = await testdata('notice.log');
    await fs.writeFile(logPath, notice.trimEnd());

    await tail.poll();
    assert.deepEqual(shown, []);

    await tail.stop();
    assert.deepEqual(shown.map(({ line }) => line), [shownAs(notice)],
      'nothing will finish the line once the session ended, so it is shown as it is');
  });

  it('reads what was written since the last look when the session ends', async () => {
    tail.start();
    await fs.writeFile(logPath, await testdata('notice.log'));

    await tail.stop();

    assert.equal(shown.length, 1, 'the last lines a process wrote must not be lost to the poll interval');
  });

  it('waits for a log that does not exist yet', async () => {
    await tail.poll();
    assert.deepEqual(shown, []);

    await fs.writeFile(logPath, await testdata('notice.log'));
    await tail.poll();

    assert.equal(shown.length, 1, 'the file appeared after the first look, and its notice must still be shown');
  });

  it('reads a log created again under the same name from its start', async () => {
    await fs.writeFile(logPath, await testdata('everything.log'));
    await tail.poll();
    shown = [];

    const notice = await testdata('notice.log');
    await fs.rm(logPath);
    await fs.writeFile(logPath, notice);
    await tail.poll();

    assert.deepEqual(shown.map(({ line }) => line), [shownAs(notice)],
      'the new file is shorter than what was read of the old one, and starts over');
  });
});
