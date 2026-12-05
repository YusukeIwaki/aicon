// Exit code contract (spec section 12).
export const ExitCode = {
  Ok: 0,
  Usage: 2,
  Resolution: 3,
  Trust: 4,
  MissingDependency: 5,
  Runtime: 6,
  Timeout: 7,
  Sigint: 130,
  Sigterm: 143,
} as const;

export interface Hint {
  /** REQUIRE command that was missing, when applicable. */
  command?: string;
  /** Reference (URL or text) from `REQUIRE <cmd> -- refer <ref>`. */
  refer?: string;
  message: string;
}

export class AiconError extends Error {
  readonly exitCode: number;
  readonly hints: Hint[];
  /** Raw exit code of an underlying runtime, kept separately from the mapped code. */
  readonly runtimeExitCode?: number;

  constructor(
    message: string,
    exitCode: number,
    opts: { hints?: Hint[]; runtimeExitCode?: number } = {},
  ) {
    super(message);
    this.name = "AiconError";
    this.exitCode = exitCode;
    this.hints = opts.hints ?? [];
    this.runtimeExitCode = opts.runtimeExitCode;
  }
}

export function usageError(message: string): AiconError {
  return new AiconError(message, ExitCode.Usage);
}
