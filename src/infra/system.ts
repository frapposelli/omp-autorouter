// The ambient system: wall-clock time, randomness and the environment. Everything else receives these as arguments
// (src/host passes them in), so a test can fix both.

export const system = {
  now: (): number => Date.now(),
  random: (): number => Math.random(),
  env: process.env,
};
