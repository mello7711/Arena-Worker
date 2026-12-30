// One input owner across desktop and browser. Cleanup completes before a handoff.
class ControlSession {
  constructor({ cleanup, released, idleMs = 10000, cooldownMs = 2000, timers = globalThis }) {
    this.cleanup = cleanup; this.released = released; this.idleMs = idleMs;
    this.cooldownMs = cooldownMs; this.timers = timers;
    this.owner = null; this.epoch = 0; this.interruptGeneration = 0;
    this.tail = Promise.resolve(); this.cleaning = Promise.resolve(); this.blockedUntil = 0;
  }
  async acquire(kind, cancelled = () => false) {
    const generation = this.interruptGeneration;
    const previous = this.tail;
    let unlock; this.tail = new Promise(resolve => { unlock = resolve; });
    await previous;
    try {
      await this.cleaning;
      if (cancelled()) throw new Error('Control request cancelled');
      if (generation !== this.interruptGeneration || Date.now() < this.blockedUntil) {
        throw Object.assign(new Error('USER_CONTROL: human input interrupted automation; wait for the user'), { code: 'USER_CONTROL' });
      }
      this.timers.clearTimeout(this.idleTimer);
      if (this.owner && this.owner !== kind) await this.release('handoff');
      if (cancelled() || generation !== this.interruptGeneration) throw new Error('Control request cancelled');
      this.owner = kind;
      const epoch = ++this.epoch;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        if (this.owner === kind && this.epoch === epoch) {
          this.idleTimer = this.timers.setTimeout(() => {
            this.release('idle').catch(() => {});
          }, this.idleMs);
          this.idleTimer?.unref?.();
        }
        unlock();
      };
    } catch (error) { unlock(); throw error; }
  }
  async release(reason, interrupt = false) {
    if (interrupt) {
      this.interruptGeneration++;
      this.blockedUntil = Date.now() + this.cooldownMs;
    }
    this.timers.clearTimeout(this.idleTimer);
    const owner = this.owner;
    if (!owner) return this.cleaning;
    this.owner = null; const epoch = ++this.epoch;
    const cleaning = this.cleaning.catch(() => {}).then(async () => {
      try {
        await this.cleanup(owner, reason);
        this.released?.(owner, reason);
      } catch (error) {
        if (this.epoch === epoch && this.owner === null) this.owner = owner;
        throw error;
      }
    });
    // A failed release prevents the next input owner from being granted.
    this.cleaning = cleaning;
    return cleaning;
  }
}
module.exports = { ControlSession };
