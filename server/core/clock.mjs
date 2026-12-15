// The real clock. Everything time-dependent takes a clock argument instead of
// calling Date.now(), so tests can pass a fake one (tests/helpers/clock.mjs).
export const systemClock = { now: () => Date.now() };
