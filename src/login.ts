import * as vscode from 'vscode';
import { MirrordAPI } from './api';
import { getMirrordBinary } from './binaryManager';
import { approvalUrl, cliErrorText, loginSummary, OperatorLogin, Whoami } from './cliOutput';
import { EnvVars } from './config';
import { globalContext } from './extension';
import { NotificationBuilder } from './notification';
import Logger from './logger';

/**
 * Key of the last URL logged in to from the IDE, offered in the next Log in prompt.
 */
const LAST_LOGIN_URL = 'mirrord-last-login-url';

/**
 * Name of the task `mirrord login` starts, and finishes with its final message.
 */
const LOGIN_TASK = 'mirrord login';

export const loginCommandId = 'mirrord.login';
export const logoutCommandId = 'mirrord.logout';
export const whoamiCommandId = 'mirrord.whoami';

/**
 * Upper bound for scheduling a redraw at the end of the login in use: logins last 24 hours, and a
 * longer timer would only be cleared by the next refresh anyway.
 */
const MAX_EXPIRY_REDRAW_MS = 25 * 60 * 60 * 1000;

/**
 * The logins last read, `undefined` until a session or a login command has run.
 */
let lastWhoami: Whoami | undefined;

/**
 * A CLI and the variables it runs with. A session's are the launch configuration's `env`, where
 * `HOME` decides which login store the CLI reads, so the login commands that act for a session run
 * with them too; commands the user starts from the palette run with the extension host's.
 */
export interface CliRun {
  cliPath: string;
  env: EnvVars;
}

/**
 * The CLI and variables the last session or login command used. Background refreshes reuse them
 * instead of resolving the binary again, which shows a notification and may check for updates.
 */
let lastRun: CliRun | undefined;

/**
 * Counts the `whoami` reads started, so a slow read that finishes after a newer one cannot put the
 * older logins back.
 */
let whoamiReads = 0;

let expiryRedraw: NodeJS.Timeout | undefined;
const summaryChanged = new vscode.EventEmitter<void>();

/**
 * Fires when the line about the operator login in use changes.
 */
export const onLoginSummaryChange = summaryChanged.event;

/**
 * One line about the operator login in use, computed now, so it says "expired" once the login
 * ended; `undefined` when there are no operator logins or none were read yet.
 */
export function currentLoginSummary(): string | undefined {
  return lastWhoami === undefined ? undefined : loginSummary(lastWhoami, new Date());
}

/**
 * Keeps the logins just read, and redraws the status bar now and again when the login in use ends.
 */
function setWhoami(whoami: Whoami): void {
  lastWhoami = whoami;
  clearTimeout(expiryRedraw);
  const active = whoami.operators.find(login => login.active);
  const untilExpiry = active === undefined ? NaN : new Date(active.expiresAt).getTime() - Date.now();
  if (untilExpiry > 0 && untilExpiry < MAX_EXPIRY_REDRAW_MS) {
    expiryRedraw = setTimeout(() => summaryChanged.fire(), untilExpiry + 1000);
  }
  summaryChanged.fire();
}

/**
 * Forgets the logins, when the current CLI cannot read them: showing the old ones would name an
 * operator and an account that may no longer be true.
 */
function clearWhoami(): void {
  if (lastWhoami === undefined) {
    return;
  }
  lastWhoami = undefined;
  clearTimeout(expiryRedraw);
  summaryChanged.fire();
}

/**
 * Runs `mirrord whoami -o json` and keeps the result, unless a newer read started meanwhile.
 */
async function readWhoami(run: CliRun): Promise<{ whoami: Whoami } | { failure: string }> {
  const read = ++whoamiReads;
  const result = await new MirrordAPI(run.cliPath).whoami(run.env);
  if (read === whoamiReads) {
    if ('whoami' in result) {
      setWhoami(result.whoami);
    } else {
      clearWhoami();
    }
  }
  return result;
}

/**
 * Runs a command the user started, telling them when the CLI could not even start.
 */
async function reportingFailures(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    Logger.error(`mirrord login command failed: ${err}`);
    new NotificationBuilder().withMessage(`mirrord could not run: ${err}`).error();
  }
}

/**
 * The CLI for a command the user started, shown as an error when there is none.
 */
async function userRun(): Promise<CliRun | undefined> {
  const cliPath = await getMirrordBinary(false);
  if (!cliPath) {
    new NotificationBuilder()
      .withMessage("Couldn't download mirrord binaries or find local one in path")
      .error();
    return undefined;
  }
  lastRun = { cliPath, env: {} };
  return lastRun;
}

/**
 * Reads the logins again with `run`, or with the CLI and variables used last, and updates the
 * status bar line. Shows nothing: it runs after sessions, when the user did not ask for it.
 */
export async function refreshLogins(run?: CliRun): Promise<void> {
  lastRun = run ?? lastRun;
  if (lastRun === undefined) {
    return;
  }
  try {
    await readWhoami(lastRun);
  } catch (err) {
    Logger.info(`could not read the mirrord logins: ${err}`);
  }
}

/**
 * Shows the CLI's expired-login message with a Log in action for `url`, or for the login
 * `mirrord whoami` names as active when `url` is not given. `run` is the CLI that failed and the
 * variables it ran with: the lookup and the login use both, so the renewed login is the one the
 * next launch reads.
 */
export async function showLoginExpired(message: string, url: string | undefined, run: CliRun): Promise<void> {
  lastRun = run;
  let loginUrl = url;
  if (loginUrl === undefined) {
    try {
      const result = await readWhoami(run);
      if ('whoami' in result) {
        loginUrl = result.whoami.activeOperator ?? undefined;
      }
    } catch (err) {
      Logger.info(`could not find the expired login: ${err}`);
    }
  } else {
    // Not awaited: the notification below stays open until the user acts on it.
    refreshLogins(run);
  }

  const notification = new NotificationBuilder().withMessage(message);
  if (loginUrl !== undefined) {
    const target = loginUrl;
    notification.withGenericAction("Log in", async () => reportingFailures(() => login(target, run)));
  }
  await notification.error();
}

/**
 * Asks for the operator URL, offering the last one used.
 */
async function askForUrl(): Promise<string | undefined> {
  return await vscode.window.showInputBox({
    title: 'Log in to a mirrord operator',
    prompt: 'The operator URL your admin gave you. mirrord opens your browser to sign in.',
    placeHolder: 'https://mirrord.example.com',
    value: globalContext.globalState.get<string>(LAST_LOGIN_URL),
    ignoreFocusOut: true,
    // The CLI checks the rest (HTTPS, that it is an operator) before any browser opens.
    validateInput: value => {
      try {
        const url = new URL(value.trim());
        return url.protocol === 'https:' || url.protocol === 'http:'
          ? undefined
          : 'Enter the URL with https://, for example https://mirrord.example.com';
      } catch {
        return 'Enter the URL with https://, for example https://mirrord.example.com';
      }
    },
  });
}

/**
 * Runs `mirrord login --url`. Without `url`, asks for it first. The CLI opens the browser itself;
 * the notification also offers the page, for when the browser did not open.
 *
 * `run` is the session the login is for, when it renews an expired one; the login then runs with
 * that session's CLI and variables.
 */
export async function login(url?: string, run?: CliRun): Promise<void> {
  const loginUrl = (url ?? await askForUrl())?.trim();
  if (!loginUrl) {
    return;
  }
  const target = run ?? await userRun();
  if (target === undefined) {
    return;
  }
  const api = new MirrordAPI(target.cliPath);
  await globalContext.globalState.update(LAST_LOGIN_URL, loginUrl);

  let finalMessage: string | undefined;
  const output = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: `mirrord: logging in to ${loginUrl}`,
    cancellable: true,
  }, (progress, token) => api.login(loginUrl, target.env, message => {
    if (message.type === 'NewTask' && typeof message.name === 'string') {
      const page = approvalUrl(message.name);
      if (page !== undefined) {
        progress.report({ message: 'approve the login in your browser' });
        new NotificationBuilder()
          .withMessage('Approve the mirrord login in your browser.')
          .withGenericAction('Open login page', async () => vscode.env.openExternal(vscode.Uri.parse(page, true)))
          .info();
      }
    } else if (message.type === 'FinishedTask' && message.name === LOGIN_TASK
      && message.success === true && typeof message.message === 'string') {
      finalMessage = message.message;
    }
  }, token));

  if (output.code === 0) {
    new NotificationBuilder()
      .withMessage(finalMessage ?? `Logged in to ${loginUrl}.`)
      .info();
  } else if (output.code !== null) {
    new NotificationBuilder()
      .withMessage(`mirrord login failed: ${cliErrorText(output.stderr)}`)
      .error();
  }
  await refreshLogins(target);
}

/**
 * Reads the logins for a command the user started, telling them when the CLI cannot list them.
 */
async function whoamiForUser(run: CliRun): Promise<Whoami | undefined> {
  const result = await readWhoami(run);
  if ('failure' in result) {
    new NotificationBuilder().withMessage(result.failure).error();
    return undefined;
  }
  return result.whoami;
}

function loginItem(operator: OperatorLogin): vscode.QuickPickItem & { url: string } {
  return {
    label: operator.active ? `$(pass-filled) ${operator.host}` : operator.host,
    description: operator.account,
    detail: operator.expiresIn === 'expired' ? 'expired' : `expires ${operator.expiresIn}`,
    url: operator.url,
  };
}

/**
 * Picks an operator login and runs `mirrord logout --url` for it.
 */
async function logout(): Promise<void> {
  const run = await userRun();
  if (run === undefined) {
    return;
  }
  const whoami = await whoamiForUser(run);
  if (whoami === undefined) {
    return;
  }
  if (whoami.operators.length === 0) {
    new NotificationBuilder().withMessage('You are not logged in to any mirrord operator.').info();
    return;
  }

  const picked = await vscode.window.showQuickPick(whoami.operators.map(loginItem), {
    title: 'Log out of a mirrord operator',
  });
  if (picked === undefined) {
    return;
  }

  const output = await new MirrordAPI(run.cliPath).logout(picked.url, run.env);
  if (output.code === 0) {
    new NotificationBuilder().withMessage(output.stdout.trim()).info();
  } else {
    new NotificationBuilder().withMessage(`mirrord logout failed: ${cliErrorText(output.stderr)}`).error();
  }
  await refreshLogins(run);
}

/**
 * Shows what `mirrord whoami` shows. Picking a login logs in to it, which switches to it while it is
 * valid and opens the browser when it expired; the last item logs in to another operator.
 */
async function whoami(): Promise<void> {
  const run = await userRun();
  if (run === undefined) {
    return;
  }
  const whoami = await whoamiForUser(run);
  if (whoami === undefined) {
    return;
  }

  const fallback = whoami.kubeContext === null
    ? 'No kubeconfig was found.'
    : `Without an operator login, mirrord uses your kubeconfig context ${whoami.kubeContext}.`;
  const cloud = whoami.cloud === null
    ? 'mirrord Cloud: not logged in'
    : `mirrord Cloud: ${whoami.cloud.email}, ${whoami.cloud.expiresIn === 'expired' ? 'expired' : `expires ${whoami.cloud.expiresIn}`}`;
  const anotherOperator = { label: '$(sign-in) Log in to another operator...', detail: `${fallback} ${cloud}` };

  const picked = await vscode.window.showQuickPick<vscode.QuickPickItem & { url?: string }>(
    [...whoami.operators.map(loginItem), anotherOperator],
    { title: loginSummary(whoami, new Date()) ?? 'No operator logins', placeHolder: 'Pick a login to use it, or log in again when it expired' },
  );
  if (picked === undefined) {
    return;
  }
  await login(picked.url);
}

/**
 * Registers the Log in, Log out and Who am I commands. The logins are read the first time a session
 * or one of these commands runs, so starting the IDE resolves no binary for them.
 */
export function registerLoginCommands(): void {
  globalContext.subscriptions.push(
    vscode.commands.registerCommand(loginCommandId, async () => reportingFailures(() => login())),
    vscode.commands.registerCommand(logoutCommandId, async () => reportingFailures(logout)),
    vscode.commands.registerCommand(whoamiCommandId, async () => reportingFailures(whoami)),
    summaryChanged,
    { dispose: () => clearTimeout(expiryRedraw) },
  );
}
