import { confirm, input, select } from "@inquirer/prompts";

export interface SelectOption<TValue extends string> {
  readonly value: TValue;
  readonly name: string;
  readonly description?: string;
  readonly disabled?: boolean | string;
}

export interface SelectPromptConfig<TValue extends string> {
  readonly message: string;
  readonly choices: readonly SelectOption<TValue>[];
  readonly defaultValue?: TValue;
}

export interface ConfirmPromptConfig {
  readonly message: string;
  readonly defaultValue?: boolean;
}

export interface InputPromptConfig {
  readonly message: string;
  readonly defaultValue?: string;
}

/**
 * Pluggable prompt adapter so interactive setup can be tested deterministically
 * without touching process.stdin and safely guarded in non-interactive/CI environments.
 */
export interface PromptAdapter {
  select<TValue extends string>(config: SelectPromptConfig<TValue>): Promise<TValue>;
  confirm(config: ConfirmPromptConfig): Promise<boolean>;
  input(config: InputPromptConfig): Promise<string>;
}

/**
 * Error thrown when a user cancels an interactive prompt (e.g., Ctrl+C or Escape).
 */
export class SetupCancelledError extends Error {
  constructor(message = "Interactive setup cancelled by user.") {
    super(message);
    this.name = "SetupCancelledError";
  }
}

function isPromptExitError(err: unknown): boolean {
  if (err instanceof SetupCancelledError) {
    return true;
  }
  if (err instanceof Error) {
    return (
      err.name === "ExitPromptError" ||
      err.name === "CancelPromptError" ||
      err.name === "AbortPromptError" ||
      err.message.includes("User force closed the prompt")
    );
  }
  return false;
}

/**
 * Determines whether the current environment supports interactive terminal prompts.
 * Never allows interactive prompts when `CI=true` or when `stdin`/`stdout` is not a TTY.
 */
export function isInteractiveEnvironment(): boolean {
  if (process.env["CI"] === "true" || process.env["CI"] === "1") {
    return false;
  }
  if (process.env["LAUNCHFLOW_NON_INTERACTIVE"] === "true") {
    return false;
  }
  return Boolean(process.stdin?.isTTY && process.stdout?.isTTY);
}

/**
 * Default terminal PromptAdapter backed by `@inquirer/prompts`.
 */
export class InquirerPromptAdapter implements PromptAdapter {
  public async select<TValue extends string>(
    config: SelectPromptConfig<TValue>
  ): Promise<TValue> {
    try {
      return await select<TValue>({
        message: config.message,
        choices: config.choices.map((c) => ({
          value: c.value,
          name: c.name,
          ...(c.description ? { description: c.description } : {}),
          ...(c.disabled !== undefined ? { disabled: c.disabled } : {})
        })),
        ...(config.defaultValue !== undefined ? { default: config.defaultValue } : {})
      });
    } catch (err: unknown) {
      if (isPromptExitError(err)) {
        throw new SetupCancelledError();
      }
      throw err;
    }
  }

  public async confirm(config: ConfirmPromptConfig): Promise<boolean> {
    try {
      return await confirm({
        message: config.message,
        ...(config.defaultValue !== undefined ? { default: config.defaultValue } : {})
      });
    } catch (err: unknown) {
      if (isPromptExitError(err)) {
        throw new SetupCancelledError();
      }
      throw err;
    }
  }

  public async input(config: InputPromptConfig): Promise<string> {
    try {
      return await input({
        message: config.message,
        ...(config.defaultValue !== undefined ? { default: config.defaultValue } : {})
      });
    } catch (err: unknown) {
      if (isPromptExitError(err)) {
        throw new SetupCancelledError();
      }
      throw err;
    }
  }
}

