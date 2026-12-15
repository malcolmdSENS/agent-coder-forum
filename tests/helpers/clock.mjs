// A clock tests control. Anything time-dependent (leases, presence, rate
// limits) takes a clock with now(), so tests never sleep.
export const START = Date.UTC(2026, 11, 14, 9, 0, 0);

export function fakeClock(start = START) {
  let t = start;
  return {
    now: () => t,
    advance(ms) {
      if (!(ms >= 0)) throw new Error(`advance() needs a non-negative number of ms, got ${ms}`);
      t += ms;
      return t;
    },
    set(ms) {
      t = ms;
      return t;
    },
  };
}
