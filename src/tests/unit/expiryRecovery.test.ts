import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
// The module objects themselves, not namespace copies, so the test can replace `spawn` and the
// module loader the way the code under test sees them.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import childProcess = require('child_process');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import Module = require('module');

/**
 * A value that accepts any property access, call or `new`, for the parts of the `vscode` module the
 * code under test touches only in passing (output channels, status bar, configuration).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function anything(): any {
  const target = function () { };
  return new Proxy(target, {
    get: (_target, property) => (property === 'then' ? undefined : anything()),
    apply: () => anything(),
    construct: () => anything(),
  });
}

/**
 * Wraps `members` so the members a test needs behave, and everything else is `anything()`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function withFallback(members: Record<string, unknown>): any {
  return new Proxy(members, { get: (target, property) => (property in target ? target[property as string] : anything()) });
}

const fakeVscode = withFallback({
  EventEmitter: class {
    event = () => ({ dispose() { } });
    fire() { }
    dispose() { }
  },
  window: withFallback({
    // The expiry notification: the user clicks its Log in action.
    showErrorMessage: async (_message: string, ...actions: string[]) => (actions.includes('Log in') ? 'Log in' : undefined),
    showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    withProgress: (_options: unknown, task: (progress: unknown, token: unknown) => unknown) =>
      task({ report() { } }, { onCancellationRequested() { } }),
  }),
});

const OPERATOR = 'https://mirrord.corp.example.com';
const EXPIRED = 'Your login to mirrord.corp.example.com expired. Run mirrord login --url https://mirrord.corp.example.com.';
const LAUNCH_HOME = '/tmp/launch-home';

/** What the code under test asked the CLI for: its arguments and the `HOME` it ran with. */
interface CliCall { args: string[], home: string | undefined }

/**
 * Plays the CLI with an expired login: `verify-config` and `ls` fail with it the way the real CLI
 * reports it, `whoami -o json` names it as the one in use, `login` succeeds.
 */
function fakeCli(calls: CliCall[]) {
  return (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    calls.push({ args, home: options.env.HOME });
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill() { },
    });
    let stdout = '';
    let stderr = '';
    let code = 0;
    switch (args[0]) {
      case 'whoami':
        stdout = JSON.stringify({
          operators: [{ url: OPERATOR, host: 'mirrord.corp.example.com', account: 'dev@corp.example.com', expiresAt: '2020-01-01T00:00:00Z', expiresIn: 'expired', active: true }],
          activeOperator: OPERATOR,
          kubeContext: null,
          cloud: null,
        });
        break;
      case 'login':
        stdout = JSON.stringify({ type: 'FinishedTask', name: 'mirrord login', success: true, message: 'Logged in.' });
        break;
      case 'verify-config':
        stdout = JSON.stringify({ type: 'Fail', errors: [EXPIRED], loginExpired: { host: 'mirrord.corp.example.com', url: OPERATOR } });
        break;
      default:
        stderr = `Error: ${JSON.stringify({ message: EXPIRED, code: 'mirrord::login_expired', severity: 'error', causes: [] })}`;
        code = 1;
    }
    setImmediate(() => {
      if (stdout) {
        child.stdout.emit('data', `${stdout}\n`);
      }
      if (stderr) {
        child.stderr.emit('data', `${stderr}\n`);
      }
      child.emit('close', code, null);
    });
    return child;
  };
}

/**
 * Waits until `done` holds, for work the code starts without awaiting it (the expiry notification).
 */
async function until(done: () => boolean): Promise<void> {
  for (let tick = 0; tick < 500 && !done(); tick++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(done(), 'the expected CLI calls never happened');
}

describe('renewing an expired login', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const moduleLoader = Module as any;
  const originalLoad = moduleLoader._load;
  const originalSpawn = childProcess.spawn;
  const calls: CliCall[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let login: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let api: any;

  before(() => {
    moduleLoader._load = function (request: string, ...rest: unknown[]) {
      return request === 'vscode' ? fakeVscode : originalLoad.call(this, request, ...rest);
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (childProcess as any).spawn = fakeCli(calls);
    // Loaded after the stand-ins are in place, so they see the fake `vscode` and `spawn`.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const extension = require('../../extension');
    extension.globalContext = { globalState: { get: () => undefined, update: async () => { } }, subscriptions: [] };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../logger').default.init(extension.globalContext);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    login = require('../../login');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    api = new (require('../../api').MirrordAPI)('/fake/mirrord');
  });

  after(() => {
    moduleLoader._load = originalLoad;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (childProcess as any).spawn = originalSpawn;
  });

  beforeEach(() => {
    calls.length = 0;
  });

  /**
   * A launch whose `launch.json` sets `HOME` reads its login from that home. The renewal used to run
   * `whoami` and `login` with the extension host's variables, so it renewed another home's login and
   * the next launch failed with the same expiry. Every CLI call of the recovery now runs with the
   * launch's variables.
   */
  it('looks up and renews the login with the failed launch\'s variables', async () => {
    await login.showLoginExpired(EXPIRED, undefined, { cliPath: '/fake/mirrord', env: { HOME: LAUNCH_HOME } });

    assert.deepEqual(calls.map(call => call.args[0]), ['whoami', 'login', 'whoami']);
    assert.deepEqual(calls[1]?.args, ['login', '--url', OPERATOR]);
    for (const call of calls) {
      assert.equal(call.home, LAUNCH_HOME, `mirrord ${call.args.join(' ')}`);
    }
  });

  /**
   * A launch without a config file starts with `mirrord ls`; its expiry reaches the notification
   * through the CLI's JSON error, with the variables `ls` ran with.
   */
  it('recovers from an expiry on mirrord ls with the launch\'s variables', async () => {
    await assert.rejects(api.listTargets(null, { HOME: LAUNCH_HOME }, ['pod']));
    await until(() => calls.some(call => call.args[0] === 'login'));

    assert.deepEqual(calls[1]?.args, ['whoami', '-o', 'json']);
    for (const call of calls) {
      assert.equal(call.home, LAUNCH_HOME, `mirrord ${call.args.join(' ')}`);
    }
  });

  /** A launch with a config file starts with `verify-config`, which names the login to renew. */
  it('recovers from an expiry on mirrord verify-config with the launch\'s variables', async () => {
    await assert.rejects(api.verifyConfig({ fsPath: '/workspace/.mirrord/mirrord.json' }, { HOME: LAUNCH_HOME }));
    await until(() => calls.some(call => call.args[0] === 'login'));

    assert.deepEqual(calls.find(call => call.args[0] === 'login')?.args, ['login', '--url', OPERATOR]);
    for (const call of calls) {
      assert.equal(call.home, LAUNCH_HOME, `mirrord ${call.args.join(' ')}`);
    }
  });

  /** The `verify-config` path names the login itself; the renewal still runs with the launch's variables. */
  it('renews a login verify-config named with the failed launch\'s variables', async () => {
    await login.showLoginExpired(EXPIRED, OPERATOR, { cliPath: '/fake/mirrord', env: { HOME: LAUNCH_HOME } });

    assert.deepEqual(calls.find(call => call.args[0] === 'login')?.args, ['login', '--url', OPERATOR]);
    for (const call of calls) {
      assert.equal(call.home, LAUNCH_HOME, `mirrord ${call.args.join(' ')}`);
    }
  });
});
