/** Attempt-local clock and completion signal. Never attach indefinite promise
 * handlers to a slow provider for each short-lived follow request. */
export class TurnControl {
  private timer?: NodeJS.Timeout;
  private readonly followers = new Set<() => void>();
  timedOut = false;

  arm(deadline: number, cancel: () => void) {
    this.timer = setTimeout(() => {
      this.timedOut = true;
      cancel();
    }, Math.max(1, deadline - Date.now()));
    this.timer.unref();
  }

  wait(ms: number): Promise<void> {
    return new Promise(resolve => {
      const finish = () => {
        this.followers.delete(finish);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, Math.min(ms, 25_000));
      this.followers.add(finish);
    });
  }

  wake() {
    for (const finish of this.followers) finish();
  }

  close() {
    clearTimeout(this.timer);
    this.wake();
  }
}
