import * as vscode from 'vscode';
import { ChildProcessWithoutNullStreams, spawn, execFile } from 'child_process';
import { globalContext } from './extension';
import { tickMirrordForTeamsCounter } from './mirrordForTeams';
import { NotificationBuilder } from './notification';
import { MirrordStatus } from './status';
import { EnvVars, VerifiedConfig } from './config';
import { PathLike } from 'fs';
import { UserSelection } from './targetQuickPick';
import Logger from './logger';
import { LOGIN_EXPIRED_CODE, Whoami, parseCliError, parseWhoami, whoamiFailure } from './cliOutput';
import { CliRun, showLoginExpired } from './login';
import { attachedLayerLog } from './layerLog';

/**
* Key to access the feedback counter (see `tickFeedbackCounter`) from the global user config.
*/
const FEEDBACK_COUNTER = 'mirrord-feedback-counter';

/**
* Amount of times we run mirrord before prompting for user feedback.
*/
const FEEDBACK_COUNTER_REVIEW_AFTER = 100;

/**
* Key to access the feedback counter (see `tickSlackCounter`) from the global user config.
*/
const SLACK_COUNTER = 'mirrord-slack-counter';

/**
* Amount of times we run mirrord before inviting the user to join the Slack server.
*/
const SLACK_COUNTER_PROMPT_AFTER = 10;

/**
* Key to access the feedback counter (see `tickNewsletterCounter`) from the global user config.
*/
export const NEWSLETTER_COUNTER = 'mirrord-newsletter-counter';

/**
* Amount of times we run mirrord before inviting the user to sign up to the newsletter.
*/
const NEWSLETTER_COUNTER_PROMPT_AFTER_FIRST = 20;
const NEWSLETTER_COUNTER_PROMPT_AFTER_SECOND = 100;

/**
* How long `mirrord ext` may print nothing before the session is given up on. The CLI prints a
* `KeepAlive` line every 20 seconds while it waits on the cluster, such as for a branch database
* or a target restart, so only a start that stopped making progress stays silent this long.
*/
const EXT_IDLE_TIMEOUT_MS = 120 * 1000;

/**
* Environment variable name for listing targets with a specific type via the CLI 'ls' command.
*/
const MIRRORD_LS_TARGET_TYPES_ENV = "MIRRORD_LS_TARGET_TYPES";

/**
* Level of the notification, different levels map to different notification boxes.
*/
type NotificationLevel = "Info" | "Warning";

/**
* Represents an [`IdeAction`] that is a link button in the pop-up box.
*/
interface Link {
  kind: "Link";
  label: string;
  link: string;
}

/**
* The actions of an [`IdeMessage`].
*
* TODO(alex): Add more possibilities as variants: `Link | Button | Close`.
*/
type IdeAction = Link;

/**
* Special mirrord -> IDE message, containing the message text, how to display it and more.
*/
interface IdeMessage {
  /**
  * Identifies this message, used to map a message with a `configEntry`.
  *
  * Not shown to the user.
  */
  id: string,

  /**
  * Level we should display this message as.
  */
  level: NotificationLevel,

  /**
  * The main content of the message, that fills the pop-up box.
  */
  text: string,

  /**
  * Buttons/actions that this message might contain.
  */
  actions: Set<IdeAction>
}

/**
 * Replaces the "plugin" platform query parameter in the given link with "vscode"
 */
function changeQueryParam(link: string): string {
  return link.replace("utm_medium=cli", "utm_medium=vscode").replace("utm_medium=plugin", "utm_medium=vscode");
}

/**
* Handles the mirrord -> IDE messages that come in json format.
*
* These messages contain more information than just text, see [`IdeMessage`].
*/
function handleIdeMessage(message: IdeMessage) {
  const notificationBuilder = new NotificationBuilder().withMessage(message.text);

  // Prepares each action.
  message.actions.forEach((action) => {
    switch (action.kind) {
      case "Link": {
        notificationBuilder.withGenericAction(action.label, async () => {
          vscode.env.openExternal(vscode.Uri.parse(changeQueryParam(action.link)));
        });
        break;
      }
    }
  });

  // Special case: allow users to dismiss the multipod warning.
  if (message.id === "multipod_warning") {
    // inject a dismiss action into actions
    notificationBuilder.withDisableAction('promptMultipodTarget');
  }

  // Special case: allow users to dismiss the queue splitting nudge.
  if (message.id === "queue_splitting_hint") {
    notificationBuilder.withDisableAction('promptQueueSplitting');
  }

  // Do any processing BEFORE this block, this is where notifications get fired.
  switch (message.level) {
    case "Info": {
      notificationBuilder.info();
      break;
    }
    case "Warning": {
      notificationBuilder.warning();
      break;
    }
  }
}

/**
 * A mirrord target found in the cluster.
 */
export interface FoundTarget {
  /**
   * The path of this target, as in the mirrord config.
   */
  path: string;
  /**
   * Whether this target is available.
   */
  available: boolean;
};

/**
 * The new format of `mirrord ls`, including target availability and namespaces info.
 */
export interface MirrordLsOutput {
  /**
   * The targets found in the current namespace.
   */
  targets: FoundTarget[];
  /**
   * The namespace where the lookup was done.
   *
   * If the CLI does not support listing namespaces, this is undefined.
   */
  current_namespace?: string;
  /**
   * All namespaces visible to the user.
   *
   * If the CLI does not support listing namespaces, this is undefined.
   */
  namespaces?: string[];
};

/**
 * Checks whether the JSON value is in the @see MirrordLsOutput format.
 *
 * @param output JSON parsed from `mirrord ls` stdout
 */
function isRichMirrordLsOutput(output: MirrordLsOutput | string[]): output is MirrordLsOutput {
  return "targets" in output && "current_namespace" in output && "namespaces" in output;
}

/**
 * Rejection of a CLI call that failed because the operator login expired. The user has already
 * been shown the expiry with a Log in action, so callers skip their own failure notification.
 */
export class LoginExpiredError extends Error { }

/**
* Rejection of `binaryExecute` after the user cancelled the start from its progress notification.
* The user chose to stop, so callers skip their failure notification.
*/
export class StartCancelledError extends Error { }

/**
 * Shows the CLI's JSON error from `stderr` and returns what to reject the call with, `undefined`
 * when stderr holds no such error. An expired login gets a Log in action instead of the generic
 * notification; `run` is the CLI that failed and the variables it ran with, so the renewal reads
 * and writes the login that run reads.
 */
function reportCliError(stderr: string, run: CliRun): LoginExpiredError | string | undefined {
  const error = parseCliError(stderr);
  if (error === undefined) {
    return undefined;
  }

  if (error.code === LOGIN_EXPIRED_CODE) {
    showLoginExpired(error.message, undefined, run);
    return new LoginExpiredError(error.message);
  }

  const notification = new NotificationBuilder()
    .withMessage(`mirrord error: ${error.message}`);
  if (error.help) {
    const help = error.help;
    notification.withGenericAction("Help", async () => {
      vscode.window.showInformationMessage(help);
    });
  }
  notification.error();
  return error.message;
}

/**
 * What a login command printed and how it ended.
 */
export interface LoginCommandOutput {
  code: number | null;
  stdout: string;
  stderr: string;
}

// Display error message with help
export function mirrordFailure(error: string) {
  new NotificationBuilder()
    .withMessage(`${error}. Please check the logs/errors.`)
    .withGenericAction("Get help on Slack", async () => {
      vscode.env.openExternal(vscode.Uri.parse('https://metalbear.com/slack'));
    })
    .withGenericAction("Open an issue on GitHub", async () => {
      vscode.env.openExternal(vscode.Uri.parse('https://github.com/metalbear-co/mirrord/issues/new/choose'));
    })
    .withGenericAction("Send us an email", async () => {
      vscode.env.openExternal(vscode.Uri.parse('mailto:hi@metalbear.com'));
    })
    .error();
}

// Like the Rust MirrordExecution struct.
export class MirrordExecution {

  env: Map<string, string>;
  patchedPath: string | null;
  envToUnset: undefined | string[];
  usesOperator?: boolean;

  constructor(env: Map<string, string>, patchedPath: string | null, envToUnset: string[], usesOperator: boolean | undefined) {
    this.env = env;
    this.patchedPath = patchedPath;
    this.envToUnset = envToUnset;
    this.usesOperator = usesOperator;
  }

  static mirrordExecutionFromJson(data: string): MirrordExecution {
    const parsed = JSON.parse(data);
    return new MirrordExecution(
      new Map(Object.entries(parsed["environment"])),
      parsed["patched_path"],
      parsed["env_to_unset"],
      parsed["uses_operator"],
    );
  }

}

/**
* Sets up the args that are going to be passed to the mirrord cli.
*/
const makeMirrordArgs = (target: string | undefined, configFilePath: PathLike | null, userExecutable: PathLike | null): readonly string[] => {
  const args = ["ext"];

  if (target) {
    Logger.info(`target: ${target}`);
    args.push("-t", target);
  }

  if (configFilePath) {
    Logger.info(`config file path: ${configFilePath.toString()}`);
    args.push("-f", configFilePath.toString());
  }

  if (userExecutable) {
    Logger.info(`user executable: ${userExecutable.toString()}`);
    args.push("-e", userExecutable.toString());
  }

  return args;
};

/**
* API to interact with the mirrord CLI, runs in the "ext" mode.
*/
export class MirrordAPI {
  cliPath: string;

  /**
  * Filesystem path of the workspace folder associated with this debug launch.
  *
  * Undefined when the launch is not associated with an open workspace folder.
  */
  private readonly workspacePath: string | undefined;

  /**
   * Stores the resolved workspace branch name for reuse in `envWithBranchName`, so we don't
   * need to resolve it again for each invocation of `mirrord` in the same launch.
   */
  private workspaceBranchName: Promise<string | undefined> | undefined;

  constructor(cliPath: string, workspacePath?: string) {
    this.cliPath = cliPath;
    this.workspacePath = workspacePath;
  }

  // Return environment for the spawned mirrord cli processes.
  private static getEnv(configEnv: EnvVars): NodeJS.ProcessEnv {
    // clone env vars and add MIRRORD_PROGRESS_MODE
    return {
      ...process.env,
      ...configEnv,
      "MIRRORD_PROGRESS_MODE": "json",
      // to have "advanced" progress in IDE
      "MIRRORD_PROGRESS_SUPPORT_IDE": "true",
      "MIRRORD_IDE_NAME": "vscode",
      // to have namespaces in the `mirrord ls` output
      "MIRRORD_LS_RICH_OUTPUT": "true"
    };
  }

  // Execute the mirrord cli with the given arguments, return stdout.
  private async exec(args: string[], configEnv: EnvVars, timeoutMs?: number): Promise<string> {
    return (await this.run(args, configEnv, timeoutMs)).stdout;
  }

  // Execute the mirrord cli with the given arguments, return what it printed on both streams.
  private async run(args: string[], configEnv: EnvVars, timeoutMs?: number): Promise<{ stdout: string, stderr: string }> {
    const child = this.spawnCliWithArgsAndEnv(args, configEnv);

    return await new Promise<{ stdout: string, stderr: string }>((resolve, reject) => {
      let stdoutData = "";
      let stderrData = "";
      let timeoutHandle: NodeJS.Timeout | undefined;

      if (timeoutMs) {
        timeoutHandle = setTimeout(() => {
          child.kill('SIGTERM');
          reject(new Error(`timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }

      const cleanup = () => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
      };

      child.stdout.on("data", (data) => stdoutData += data.toString());
      child.stderr.on("data", (data) => stderrData += data.toString());

      child.stdout.on('end', () => Logger.trace(`child process stdout: ${stdoutData}`));
      child.stderr.on('end', () => Logger.trace(`child process stderr: ${stderrData}`));

      child.on("error", (err) => {
        Logger.error(err.message);
        cleanup();
        reject(`process failed: ${err.message}`);
      });

      child.on("close", (code, signal) => {
        cleanup();
        const rejection = reportCliError(stderrData, { cliPath: this.cliPath, env: configEnv });
        if (rejection !== undefined) {
          return reject(rejection);
        }

        if (code) {
          return reject(`process exited with error code: ${code}`);
        }

        if (signal !== null) {
          return reject(`process was killed by signal: ${signal}`);
        }

        resolve({ stdout: stdoutData, stderr: stderrData });
      });
    });
  }

  /**
  * Spawn the mirrord cli with the given arguments.
  * Used for reading/interacting while process still runs.
  */
  private spawnCliWithArgsAndEnv(args: readonly string[], configEnv: EnvVars): ChildProcessWithoutNullStreams {
    return spawn(this.cliPath, args, { env: MirrordAPI.getEnv(configEnv) });
  }

  /**
   * Runs mirrord --version and returns the version string.
   */
  async getBinaryVersion(): Promise<string | undefined> {
    const stdout = await this.exec(["--version"], {}, 10000); // 10 second timeout
    // parse mirrord x.y.z
    return stdout.split(" ")[1]?.trim();
  }

  /**
   * Runs `mirrord print-schema` and returns the mirrord config JSON schema.
   *
   * Fails when the binary is too old to support this command.
   */
  async printSchema(): Promise<string> {
    return await this.exec(["print-schema"], {}, 10000); // 10 second timeout
  }

  private resolveWorkspaceBranchName(): Promise<string | undefined> {
    const workspacePath = this.workspacePath;
    if (workspacePath === undefined) {
      return Promise.resolve(undefined);
    }

    return new Promise(resolve => {
      execFile("git", ["-C", workspacePath, "branch", "--show-current"], (error, stdout) => {
        if (error) {
          Logger.debug(`cannot retrieve git branch name ${error.message}`);
          resolve(undefined);
          return;
        }

        resolve(stdout.trim() || undefined);
      });
    });
  }

   /**
    * To allow people using `{{ git_branch }}` we need to do some shenaningans when running
    * `mirrord verify-config` (and other mirrord commands) so it resolves the right git
    * branch name consistently, for example, when the user launches a debugging session,
    * first `mirrord verify-config` gets invoked, so we resolve the branch name, then
    * `mirrord exec` gets invoked, and we re-use the thing we resolved.
    *
    * Checks if `configEnv` has the `MIRRORD_BRANCH_NAME` env var set, if that's the case,
    * we can just inherit the branch name, otherwise we use `resolveWorkspaceBranchName`
    * to get the branch name and append it to `configEnv`.
    * @param configEnv The env vars for this mirrord run.
    * @returns The env vars for this mirrord run with the branch name appended.
    */
  private async envWithBranchName(configEnv: EnvVars): Promise<EnvVars> {
    const configBranchName = configEnv["MIRRORD_BRANCH_NAME"];
    const inheritedBranchName = process.env["MIRRORD_BRANCH_NAME"];
    if ((configBranchName?.length ?? 0) > 0 ||
      (configBranchName === undefined && (inheritedBranchName?.length ?? 0) > 0)) {
      return configEnv;
    }

    this.workspaceBranchName ??= this.resolveWorkspaceBranchName();
    const branchName = await this.workspaceBranchName;
    return branchName === undefined
      ? configEnv
      : { ...configEnv, MIRRORD_BRANCH_NAME: branchName };
  }

  /**
  * Uses `mirrord ls` to get lists of targets and namespaces.
  *
  * Note that old CLI versions return only targets.
  *
  * @see MirrordLsOutput
  */
  async listTargets(configPath: string | null | undefined, configEnv: EnvVars, targetTypes: string[], namespace?: string,): Promise<MirrordLsOutput> {
    const args = ['ls'];
    if (configPath) {
      args.push('-f', configPath);
    }

    if (namespace !== undefined) {
      args.push('-n', namespace);
    }

    configEnv[MIRRORD_LS_TARGET_TYPES_ENV] = JSON.stringify(targetTypes);

    const stdout = await this.exec(args, await this.envWithBranchName(configEnv));

    const targets = JSON.parse(stdout) as MirrordLsOutput | string[];
    let mirrordLsOutput: MirrordLsOutput;
    if (isRichMirrordLsOutput(targets)) {
      mirrordLsOutput = targets;
    } else {
      mirrordLsOutput = {
        targets: targets.map(path => {
          return { path, available: true };
        }),
      };
    }

    return mirrordLsOutput;
  }

  /**
  * Executes the `mirrord verify-config {configPath}` command, parsing its output into a
  * `VerifiedConfig`.
  */
  async verifyConfig(configPath: vscode.Uri | null, configEnv: EnvVars): Promise<VerifiedConfig | undefined> {
    if (configPath) {
      // NOTE: `fsPath`/`_fsPath` is correct, whereas `path` is incorrect,
      // for cross-platform support. e.g.:
      //
      // _fsPath = 'c:\\dev\\latest-ide-test'
      // path = '/c:/dev/latest-ide-test'
      //
      // See the documentation for more information.
      const args = ['verify-config', '--ide', `${configPath.fsPath}`];
      const env = await this.envWithBranchName(configEnv);
      const stdout = await this.exec(args, env);

      const verifiedConfig: VerifiedConfig = JSON.parse(stdout);
      // With a config file this is the first CLI call of a session, so an expired login shows up
      // here before `ls` or `ext` run.
      if (verifiedConfig.type === 'Fail' && verifiedConfig.loginExpired) {
        const message = verifiedConfig.errors[0] ?? `Your login to ${verifiedConfig.loginExpired.host} expired.`;
        showLoginExpired(message, verifiedConfig.loginExpired.url, { cliPath: this.cliPath, env });
        throw new LoginExpiredError(message);
      }
      return verifiedConfig;
    } else {
      return undefined;
    }
  }

  /**
  * Runs a login command (`login`, `logout`, `whoami`) and returns what it printed, whatever its
  * exit code: these commands print their errors for a person, not as JSON, so the caller decides
  * how to show them. `env` holds the variables to run with on top of the extension host's: for a
  * launch's expired login, the ones that launch's commands ran with, where `HOME` picks the login
  * store; for a palette command, none. `onStdoutLine` gets each line as it arrives; cancelling
  * `token` kills the CLI.
  */
  private runLoginCommand(args: string[], env: EnvVars, onStdoutLine?: (line: string) => void, token?: vscode.CancellationToken): Promise<LoginCommandOutput> {
    const child = this.spawnCliWithArgsAndEnv(args, env);
    token?.onCancellationRequested(() => child.kill('SIGTERM'));

    return new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let pending = "";
      child.stdout.on("data", (data) => {
        stdout += data.toString();
        pending += data.toString();
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        lines.filter(line => line.length > 0).forEach(line => onStdoutLine?.(line));
      });
      child.stderr.on("data", (data) => stderr += data.toString());
      child.on("error", (err) => reject(`process failed: ${err.message}`));
      child.on("close", (code) => {
        Logger.trace(`mirrord ${args[0]} exited with ${code}, stderr: ${stderr}`);
        resolve({ code, stdout, stderr });
      });
    });
  }

  /**
  * `mirrord whoami -o json`, or what to tell the user when it fails: a CLI too old for `-o json`,
  * or the CLI's own error.
  */
  async whoami(env: EnvVars): Promise<{ whoami: Whoami } | { failure: string }> {
    const output = await this.runLoginCommand(["whoami", "-o", "json"], env);
    const whoami = output.code === 0 ? parseWhoami(output.stdout) : undefined;
    if (whoami !== undefined) {
      return { whoami };
    }
    Logger.info(`mirrord whoami -o json gave no logins: exit ${output.code}, stderr: ${output.stderr}`);
    return { failure: whoamiFailure(output.stderr) };
  }

  /**
  * `mirrord logout --url <url>`.
  */
  async logout(url: string, env: EnvVars): Promise<LoginCommandOutput> {
    return await this.runLoginCommand(["logout", "--url", url], env);
  }

  /**
  * `mirrord login --url <url>`, which opens the browser and waits for the developer to sign in.
  * The CLI reports its steps as JSON lines (`MIRRORD_PROGRESS_MODE=json`); each one goes to
  * `onProgress` parsed.
  */
  async login(url: string, env: EnvVars, onProgress: (message: Record<string, unknown>) => void, token: vscode.CancellationToken): Promise<LoginCommandOutput> {
    return await this.runLoginCommand(["login", "--url", url], env, line => {
      try {
        onProgress(JSON.parse(line));
      } catch {
        Logger.debug(`mirrord login printed a line that is not JSON: ${line}`);
      }
    }, token);
  }

  /**
  * Attaches the mirrord layer to an already-running process by PID.
  * Used on Windows where LD_PRELOAD is not available.
  *
  * @returns The layer's log file, when the CLI names one (see `attachedLayerLog`).
  */
  async attach(pid: number, configEnv: EnvVars): Promise<string | undefined> {
    const { stderr } = await this.run(["attach", pid.toString()], configEnv, 30000);
    return attachedLayerLog(stderr);
  }

  /**
  * Runs the extension execute sequence, creating agent and gathering execution runtime while also
  * setting env vars, both from system, and from `launch.json` (`configEnv`).
  *
  * Kills the CLI and fails when it prints nothing for {@link EXT_IDLE_TIMEOUT_MS}, or with
  * {@link StartCancelledError} when the user cancels the start from the progress notification.
  *
  * @param quickPickSelection target selected by the user from the quick pick widget.
  *                             `undefined` if we found the target in the config,
  *                             and the widget was not shown.
  */
  async binaryExecute(quickPickSelection: UserSelection | undefined, configFile: string | null, executable: string | null, configEnv: EnvVars): Promise<MirrordExecution> {
    tickMirrordForTeamsCounter();
    tickFeedbackCounter();
    tickSlackCounter();
    tickNewsletterCounter();

    const envWithBranch = await this.envWithBranchName(configEnv);

    /// Create a promise that resolves when the mirrord process exits
    return await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: "mirrord",
      cancellable: true
    }, (progress, token) => {
      return new Promise<MirrordExecution>((resolve, reject) => {
        const args = makeMirrordArgs(quickPickSelection?.path, configFile, executable);
        let env: EnvVars;
        if (quickPickSelection?.namespace) {
          env = { MIRRORD_TARGET_NAMESPACE: quickPickSelection.namespace, ...envWithBranch };
        } else {
          env = envWithBranch;
        }

        const child = this.spawnCliWithArgsAndEnv(args, env);

        // The CLI goes on printing once the session runs, and the idle timeout must not end it.
        let started = false;
        let idleTimeout: NodeJS.Timeout | undefined;
        const resetIdleTimeout = () => {
          clearTimeout(idleTimeout);
          if (started) {
            return;
          }
          idleTimeout = setTimeout(() => {
            child.kill();
            reject(`mirrord printed no progress for ${EXT_IDLE_TIMEOUT_MS / 1000} seconds`);
          }, EXT_IDLE_TIMEOUT_MS);
        };
        resetIdleTimeout();

        token.onCancellationRequested(() => {
          clearTimeout(idleTimeout);
          child.kill();
          reject(new StartCancelledError("mirrord start was cancelled"));
        });

        let stderrData = "";
        child.stderr.on("data", (data) => stderrData += data.toString());

        child.on("error", (err) => {
          clearTimeout(idleTimeout);
          Logger.error(err.message);
          reject(`process failed: ${err.message}`);
        });

        child.on("close", (code, signal) => {
          clearTimeout(idleTimeout);
          const rejection = reportCliError(stderrData, { cliPath: this.cliPath, env });
          if (rejection !== undefined) {
            return reject(rejection);
          }

          if (code) {
            return reject(`process exited with error code: ${code}`);
          }

          if (signal !== null) {
            return reject(`process was killed by signal: ${signal}`);
          }

          if (!started) {
            reject("mirrord exited without starting the session");
          }
        });

        const warningHandler = new MirrordWarningHandler();

        let buffer = "";
        child.stdout.on("data", (data) => {
          Logger.trace(`child process stdout: ${data}`);
          resetIdleTimeout();
          buffer += data;
          // fml - AH
          const messages = buffer.split("\n");
          for (const rawMessage of messages.slice(0, -1)) {
            if (!rawMessage) {
              break;
            }
            // remove from buffer + \n;
            buffer = buffer.slice(rawMessage.length + 1);

            let message;
            try {
              message = JSON.parse(rawMessage);
            } catch (e) {
              const errorMsg = e instanceof Error ? e.message : String(e);
              Logger.error(`Failed to parse message from mirrord: ${errorMsg} for data ${data}`);
              return;
            }

            // First make sure it's not last message
            if ((message["name"] === "mirrord preparing to launch") && (message["type"]) === "FinishedTask") {
              if (message["success"]) {
                progress.report({ message: "mirrord started successfully, launching target." });

                started = true;
                clearTimeout(idleTimeout);
                return resolve(MirrordExecution.mirrordExecutionFromJson(message["message"]));
              }
            }

            // Be very careful here, when showing messages, the notification is happy to take a json
            // object, but it won't show anything! There is no json->string conversion, it just
            // silently does nothing (no compiler warnings either).
            switch (message["type"]) {
              case "KeepAlive": {
                // Only resets the idle timeout, which any line does.
                break;
              }
              case "Warning": {
                warningHandler.handle(message["message"]);
                break;
              }
              case "Info": {
                new NotificationBuilder()
                  .withMessage(message["message"])
                  .info();
                break;
              }
              case "IdeMessage": {
                // Internal messages sent by mirrord.
                handleIdeMessage(message["message"]);
                break;
              }
              default: {
                // If it is not last message, it is progress
                let formattedMessage = message["name"];
                if (message["message"]) {
                  formattedMessage += ": " + message["message"];
                }
                progress.report({ message: formattedMessage });
                break;
              }
            }
          }
        });
      });
    });
  }
}

class MirrordWarningHandler {
  private filters: [(message: string) => boolean, string][];

  constructor() {
    this.filters = [
      [
        (message: string) => message.includes("Agent version") && message.includes("does not match the local mirrord version"),
        "promptAgentVersionMismatch",
      ]
    ];
  }

  handle(warningMessage: string) {
    const builder = new NotificationBuilder()
      .withMessage(warningMessage);

    const filter = this.filters.find(filter => filter[0](warningMessage));
    if (filter !== undefined) {
      builder.withDisableAction(filter[1]);
    }

    builder.warning();
  }
}

/**
* Updates the global feedback counter.
* After each `FEEDBACK_COUNTER_REVIEW_AFTER` mirrord runs, displays a message asking the user to leave a review in the marketplace.
*/
function tickFeedbackCounter() {
  const previousRuns = parseInt(globalContext.globalState.get(FEEDBACK_COUNTER) ?? '0');
  const currentRuns = previousRuns + 1;

  globalContext.globalState.update(FEEDBACK_COUNTER, currentRuns);

  if ((currentRuns % FEEDBACK_COUNTER_REVIEW_AFTER) === 0) {
    new NotificationBuilder()
      .withMessage(`Enjoying mirrord? Don't forget to leave a review! Also consider giving us some feedback, we'd highly appreciate it!`)
      .withGenericAction("Review", async () => {
        vscode.env.openExternal(
          vscode.Uri.parse('https://marketplace.visualstudio.com/items?itemName=MetalBear.mirrord&ssr=false#review-details')
        );
      })
      .withGenericAction("Feedback", async () => {
        vscode.commands.executeCommand(MirrordStatus.joinSlackCommandId);
      })
      .withDisableAction('promptReview')
      .info();
  }
}

/**
* Updates the global Slack counter.
* After `SLACK_COUNTER_PROMPT_AFTER` mirrord runs, displays a message asking the user to join the slack.
*/
function tickSlackCounter() {
  const previousRuns = parseInt(globalContext.globalState.get(SLACK_COUNTER) ?? '0');
  const currentRuns = previousRuns + 1;

  globalContext.globalState.update(SLACK_COUNTER, currentRuns);

  if ((currentRuns - SLACK_COUNTER_PROMPT_AFTER) === 0) {
    new NotificationBuilder()
      .withMessage(`Need any help with mirrord? Come chat with our team on Slack!`)
      .withGenericAction("Join Slack", async () => {
        vscode.commands.executeCommand(MirrordStatus.joinSlackCommandId);
      })
      .withDisableAction('promptSlack')
      .info();
  }
}

/**
* Updates the global newsletter counter.
* After `NEWSLETTER_COUNTER_PROMPT_AFTER_X` mirrord runs, displays a message asking the user to
* sign up to the mirrord newsletter
*/
function tickNewsletterCounter() {
  const previousRuns = parseInt(globalContext.globalState.get(NEWSLETTER_COUNTER) ?? '0');
  const currentRuns = previousRuns + 1;

  globalContext.globalState.update(NEWSLETTER_COUNTER, currentRuns);

  let msg;
  switch (currentRuns) {
    case NEWSLETTER_COUNTER_PROMPT_AFTER_FIRST:
      msg = "Liking what mirrord can do?\nStay in the loop with updates, tips & tricks straight from the team.";
      break;
    case NEWSLETTER_COUNTER_PROMPT_AFTER_SECOND:
      msg = "Looks like you're doing some serious work with mirrord!\nWant to hear about advanced features, upcoming releases, and cool use cases?";
      break;
    default:
      break;
  }

  if (msg) {
    new NotificationBuilder()
      .withMessage(msg)
      .withGenericAction("Subscribe to the mirrord newsletter", async () => {
        vscode.commands.executeCommand(MirrordStatus.newsletterCommandId);
      })
      .withDisableAction('promptNewsletter')
      .info();
  }
}
