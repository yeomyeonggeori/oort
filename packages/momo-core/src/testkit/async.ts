/** Settle a pending request from the test, without timers. */
export function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return {promise, resolve, reject};
}

/** Use request as the mock. Settle second, observe its effect, then settle first. */
export function createOutOfOrderQueue<T>() {
  const first = createDeferred<T>();
  const second = createDeferred<T>();
  const pending = [first.promise, second.promise];
  return {
    first,
    second,
    request(): Promise<T> {
      const next = pending.shift();
      if (!next) throw new Error('Unexpected third request');
      return next;
    },
  };
}
