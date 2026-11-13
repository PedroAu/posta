// The SDK may otherwise use a custom retry strategy even with maxAttempts=1.
// A timeout still cannot prove that the sole request did not reach AWS.
export const singleAttemptRetryStrategy = Object.freeze({
  mode: 'standard',
  async retry(next, args) { return next(args); },
});
