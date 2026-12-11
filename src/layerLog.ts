import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/**
 * Shows the user the lines of an attached process's mirrord layer log.
 *
 * On Windows the layer never writes to its process's stdout or stderr: each process it hooks writes
 * its own log file. `mirrord exec` relays those lines itself, but `mirrord attach`, which this
 * extension uses on Windows, only names the file, in a `layer log: <path>` line on its stderr.
 * So the extension follows the file while the debug session runs, the way the CLI's relay does
 * (`mirrord/cli/src/layer_relay.rs` in the mirrord repo): notices always, and every other line
 * only when the layer's `MIRRORD_LOG` asked for them, which the file's first line records.
 */

/** What `mirrord attach` prints on stderr before the path of the layer's log file. */
const LAYER_LOG_PREFIX = 'layer log: ';

/**
 * Finds the layer's log file in what `mirrord attach` printed on stderr.
 *
 * @returns The file's path, or `undefined` when there's none to follow: a CLI too old to print the
 * line, or one that couldn't find the file and printed where to look instead.
 */
export function attachedLayerLog(stderr: string): string | undefined {
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.startsWith(LAYER_LOG_PREFIX)) {
      continue;
    }
    const logPath = line.slice(LAYER_LOG_PREFIX.length).trim();
    // The fallback names a pattern ("the newest mirrord-layer_*_pid… file in …"), not a file.
    if (path.win32.isAbsolute(logPath) && !logPath.includes('*')) {
      return logPath;
    }
  }
  return undefined;
}

/** The level column of a notice: a line for the user, which is always shown. */
const NOTICE_LEVEL = 'NOTICE';

/** The level column of the file's first line, which says which lines the user may see. */
const HEADER_LEVEL = 'HEADER';

/** The header's message, before `notices` or `everything`. */
const HEADER_TEXT = 'mirrord layer log, relay=';

/** Which of a log's lines the user may see, as its header says. */
enum Relay {
  /** `MIRRORD_LOG` wasn't set: notices only. */
  Notices,
  /** The user asked for every line with `MIRRORD_LOG`. */
  Everything,
}

/** What kind of line {@link LayerLogTail} hands on. */
export enum LineKind {
  /** A notice: a warning or error the layer wants the user to see. */
  Notice,
  /** Any other line, shown because `MIRRORD_LOG` asked for it. */
  Trace,
}

/** One layer log line, in its columns: `tid( 1234) <time> <level> <message>`. */
interface LogLine {
  /** The line from its time on: what the user is shown. */
  text: string;
  level: string;
  message: string;
}

function parseLogLine(line: string): LogLine | undefined {
  if (!line.startsWith('tid(')) {
    return undefined;
  }
  const close = line.indexOf(') ');
  if (close < 0) {
    return undefined;
  }
  const text = line.slice(close + 2);
  const afterTime = text.indexOf(' ');
  if (afterTime < 0) {
    return undefined;
  }
  // The level is padded on the left (` INFO`), like tracing's.
  const rest = text.slice(afterTime + 1).trimStart();
  const afterLevel = rest.indexOf(' ');
  const level = afterLevel < 0 ? rest : rest.slice(0, afterLevel);
  const message = afterLevel < 0 ? '' : rest.slice(afterLevel + 1);
  return { text, level, message };
}

/**
 * The process a log belongs to, from its file name:
 * `mirrord-layer_<yyyymmdd>_<hhmmss>_<process>_pid<pid>_s<session>_l<launch>`.
 */
function processOfLog(logPath: string): string {
  const name = path.win32.basename(logPath);
  const match = /^mirrord-layer_\d{8}_\d{6}_(?<process>.+)_pid(?<pid>\d+)(?:_|$)/.exec(name);
  return match?.groups ? `${match.groups.process}[${match.groups.pid}]` : name;
}

/** The byte that ends a line. */
const LINE_FEED = 0x0a;

/** The most one read takes from the file, so one chatty process can't stall the extension. */
const MAX_BYTES_PER_READ = 256 * 1024;

/** How often {@link LayerLogTail.start} looks for new lines, like the CLI's relay. */
const POLL_INTERVAL_MS = 100;

/**
 * Follows one layer log file, and hands each line the user may see to `show`, as
 * `<process>[<pid>] <the line from its time on>`.
 *
 * Call {@link start} when the session starts and {@link stop} when it ends; or drive it with
 * {@link poll}.
 *
 * - A file that doesn't exist yet is waited for.
 * - A file that shrinks, or is created again, is read from its start.
 * - A line is shown only once its end is written, except at {@link stop}, when nothing will
 *   finish it.
 */
export class LayerLogTail {
  private readonly process: string;
  private position = 0;
  /** When the file being read was created, to notice one created again under the same name. */
  private created: number | undefined;
  /** Bytes after the last line break: a line still being written. */
  private pending = Buffer.alloc(0);
  private relay = Relay.Notices;
  /** How the last line was shown, if it was, for a line that continues it. */
  private lastShown: LineKind | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** The read in progress, so two never overlap and {@link stop} can wait for it. */
  private reading: Promise<void> = Promise.resolve();
  private readonly decoder = new TextDecoder('utf-8');

  constructor(
    private readonly logPath: string,
    private readonly show: (line: string, kind: LineKind) => void,
  ) {
    this.process = processOfLog(logPath);
  }

  /** Starts reading the file every {@link POLL_INTERVAL_MS}. */
  start(): void {
    if (this.timer === undefined) {
      this.timer = setInterval(() => void this.poll(), POLL_INTERVAL_MS);
    }
  }

  /**
   * Stops following the file: reads it to its end one last time, and shows the line held back,
   * finished or not.
   */
  async stop(): Promise<void> {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.poll();
    this.flushPending();
  }

  /** Reads what the file grew by, and shows its complete lines. */
  poll(): Promise<void> {
    // A failed read (the file busy or going away) is tried again at the next poll, so it must not
    // reject the chain every later read waits on.
    this.reading = this.reading.then(() => this.read()).catch(() => undefined);
    return this.reading;
  }

  private async read(): Promise<void> {
    let file: fs.FileHandle;
    try {
      file = await fs.open(this.logPath, 'r');
    } catch {
      // Not created yet, or removed: there's nothing to read until it's there again.
      return;
    }
    try {
      const stat = await file.stat();
      // NOTE: NTFS can give a file created again under the same name its predecessor's creation
      // time, so a shorter file is the surer sign.
      if (stat.size < this.position || (this.created !== undefined && stat.birthtimeMs !== this.created)) {
        // Another file under the same name: what was held back is all the old one will ever have.
        this.flushPending();
        this.position = 0;
        this.relay = Relay.Notices;
      }
      this.created = stat.birthtimeMs;

      for (;;) {
        const chunk = Buffer.alloc(Math.min(MAX_BYTES_PER_READ, stat.size - this.position));
        if (chunk.length === 0) {
          break;
        }
        const { bytesRead } = await file.read(chunk, 0, chunk.length, this.position);
        if (bytesRead === 0) {
          break;
        }
        this.position += bytesRead;
        this.take(chunk.subarray(0, bytesRead));
      }
    } finally {
      await file.close();
    }
  }

  private take(bytes: Buffer): void {
    let rest = Buffer.concat([this.pending, bytes]);
    let end: number;
    while ((end = rest.indexOf(LINE_FEED)) >= 0) {
      // Decoded only once whole, so a character split across two reads is never mangled.
      this.showLine(this.decoder.decode(rest.subarray(0, end)));
      rest = rest.subarray(end + 1);
    }
    this.pending = Buffer.from(rest);
  }

  private flushPending(): void {
    if (this.pending.length > 0) {
      const line = this.decoder.decode(this.pending);
      this.pending = Buffer.alloc(0);
      this.showLine(line);
    }
  }

  private showLine(raw: string): void {
    const line = raw.replace(/\r$/, '');
    const parsed = parseLogLine(line);
    if (parsed === undefined) {
      // An event whose own text held a line break: the rest belongs to the line before.
      if (this.lastShown !== undefined) {
        this.show(`${this.process} ${line}`, this.lastShown);
      }
      return;
    }

    if (parsed.level === HEADER_LEVEL) {
      this.relay = parsed.message === `${HEADER_TEXT}everything` ? Relay.Everything : Relay.Notices;
      this.lastShown = undefined;
      return;
    }

    if (parsed.level === NOTICE_LEVEL) {
      this.lastShown = LineKind.Notice;
    } else if (this.relay === Relay.Everything) {
      this.lastShown = LineKind.Trace;
    } else {
      this.lastShown = undefined;
      return;
    }
    this.show(`${this.process} ${parsed.text}`, this.lastShown);
  }
}
