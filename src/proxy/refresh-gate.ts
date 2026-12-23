/**
 * Closed once, when the proxy shuts down: no token refresh starts after that.
 *
 * A refresh rotates the refresh token as soon as the server has answered. The
 * refresh loop goes through the accounts one by one, so while a shutdown
 * waited for the refresh in flight, the loop started the next one, and the
 * process exited before its answer arrived: that account was logged out.
 */
let closed = false;

/** Let running refreshes finish, but start no new ones. */
export function stopNewRefreshes(): void {
  closed = true;
}

export function newRefreshesStopped(): boolean {
  return closed;
}

/** For tests that share this module. */
export function allowNewRefreshes(): void {
  closed = false;
}
