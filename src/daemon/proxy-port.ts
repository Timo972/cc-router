import { ACCOUNTS_PATH, PROXY_PORT } from "../config/paths.js";
import { isProcessAlive, readPidRecord, type PidRecord } from "./pid.js";
import { instanceLockPath, readInstanceRecord, type InstanceRecord } from "./instance-lock.js";

export interface ProxyPortDeps {
  readPidRecord: () => PidRecord | null;
  readInstanceRecord: () => InstanceRecord | null;
  isAlive: (pid: number) => boolean;
  fallback: number;
}

const defaultDeps = (): ProxyPortDeps => ({
  readPidRecord: () => readPidRecord(),
  readInstanceRecord: () => readInstanceRecord(instanceLockPath(ACCOUNTS_PATH)),
  isAlive: isProcessAlive,
  fallback: PROXY_PORT,
});

/**
 * The port the local proxy listens on, for commands that talk to it (`stop`,
 * `status`, `accounts`). `start --port N` is not saved anywhere else, so these
 * used to probe the default port, find nothing, and act as if no proxy ran.
 *
 * Order: the daemon's PID file, then the lock of the default accounts file
 * (which a plain `--foreground` run also holds), then the default port. A
 * record only counts while its process is alive.
 */
export function resolveProxyPort(deps: ProxyPortDeps = defaultDeps()): number {
  const pidRecord = deps.readPidRecord();
  if (pidRecord?.port !== undefined && deps.isAlive(pidRecord.pid)) return pidRecord.port;
  const instance = deps.readInstanceRecord();
  if (instance && instance.port > 0 && deps.isAlive(instance.pid)) return instance.port;
  return deps.fallback;
}
