/** Escape a value for a launchd plist <string> (XML text). */
export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * One double-quoted word for a systemd unit (systemd.syntax(7)): `\` and `"`
 * are backslash-escaped and `%` (a specifier) is doubled. In a command line
 * `$` would expand a variable, so `execStart` doubles it too. Unquoted, a PATH
 * or home directory with a space splits into several words.
 */
export function systemdQuote(value: string, execStart = false): string {
  let escaped = value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/%/g, "%%");
  if (execStart) escaped = escaped.replace(/\$/g, () => "$$");
  return `"${escaped}"`;
}
