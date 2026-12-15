/**
 * A cc-router file (accounts.json, config.json) exists but cannot be used as
 * it is. Thrown instead of treating the file as empty: a read-modify-write
 * that starts from an empty list or object saves only its own change and
 * deletes everything else the file held, such as other accounts' refresh
 * tokens or the proxy secret. Nothing has been written when this is thrown.
 */
export class ConfigFileError extends Error {
  constructor(
    readonly filePath: string,
    /** What is wrong with the file, e.g. "it is not valid JSON (...)". */
    readonly detail: string,
    options: { cause?: unknown; backupPath?: string } = {},
  ) {
    const restore = options.backupPath
      ? ` or restore the last good copy from ${options.backupPath}`
      : "";
    super(
      `Cannot use ${filePath}: ${detail}. Nothing was changed. Fix the file${restore}, then try again.`,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "ConfigFileError";
  }
}
