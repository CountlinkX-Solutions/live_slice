// Stand-ins for the chunk loader tests: a fetch whose replies the test sends,
// and a scheduler that runs the loader's publish only when told to.

// A fetch that records every call and answers only when the test calls
// `respond(body, {status})` or `fail(error)` on it. Like a server that
// already sent its reply, it does not reject when the request is aborted:
// the call's `init.signal` tells whether it was, and `respondLate` sends a
// reply anyway, which the loader must ignore.
export function fakeFetch() {
  const calls = [];
  const fetch = (url, init = {}) => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const call = {
      url: String(url),
      init,
      settled: false,
      respond(body, { status = 200 } = {}) {
        call.settled = true;
        resolve(fakeResponse(body, status));
      },
      respondLate(body) {
        call.respond(body);
      },
      fail(error) {
        call.settled = true;
        reject(error);
      },
    };
    calls.push(call);
    return promise;
  };
  fetch.calls = calls;
  return fetch;
}

// A response whose body is `body`: as JSON for `json()`, as is for
// `arrayBuffer()` (pass an ArrayBuffer for binary chunks).
export function fakeResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => structuredClone(body),
    arrayBuffer: async () => body,
  };
}

// A scheduler for the loader's `schedule` option: callbacks wait until
// `run()`; the returned function cancels one.
export function manualSchedule() {
  const queue = [];
  const schedule = (callback) => {
    queue.push(callback);
    return () => {
      const index = queue.indexOf(callback);
      if (index !== -1) queue.splice(index, 1);
    };
  };
  schedule.run = () => {
    for (const callback of queue.splice(0)) callback();
  };
  schedule.pending = () => queue.length;
  return schedule;
}

// Lets pending promise chains and zero-delay timers (the fake IndexedDB
// completes its requests on timers) run.
export async function settle(turns = 4) {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}
