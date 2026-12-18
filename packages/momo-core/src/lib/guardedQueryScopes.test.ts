import { expect, it } from "vitest";
import { runPermissionLossScenario } from "../testkit";
import { ApiError } from "./api";
import {
  claimGuardedCache, createGuardedReader, purgeGuardedQueries, type GuardedReadEvents,
} from "./guardedQueryScopes";

function observe(client: object) {
  const reader = createGuardedReader<string>(client, "mail");
  const unmount = reader.mount();
  let events!: GuardedReadEvents<string>;
  const stop = reader.observe(source => {
    events = source;
    return () => {};
  });
  return { reader, events, dispose: () => { stop(); unmount(); } };
}

it("retains a previous grant on transient failure only until denial, including automatic retries", async () => {
  const client = {};
  const { reader, events, dispose } = observe(client);
  events.local("manual");
  expect(reader.getState().status).toBe("checking");
  await runPermissionLossScenario(403, status => {
    if (status === 200) {
      events.start();
      events.success("server");
      events.start();
      events.failure(new ApiError(500, "offline"), { keepPrevious: true, retrying: false });
      expect(reader.getState().data).toBe("server");
    } else {
      if (status === 403) events.start();
      events.failure(new ApiError(status, "failed"), { keepPrevious: true, retrying: status === 403 });
      events.local("rollback");
      expect(reader.getState()).toMatchObject({ status: "denied", data: undefined });
    }
    return reader.getState().status === "granted";
  });
  dispose();
  const next = observe(client);
  next.events.cached("cached");
  expect(next.reader.getState().status).toBe("denied");
  next.events.start();
  next.events.success("fresh");
  expect(next.reader.getState().data).toBe("fresh");
  next.dispose();
});

it("a write denial invalidates pending reads and a purge invalidates pending denials and dormant caches", () => {
  const client = {};
  const entry = {};
  const { reader, events, dispose } = observe(client);
  expect(claimGuardedCache(client, entry)).toBe(true);
  events.start();
  reader.deny(new ApiError(403, "write"), 403);
  events.success("before denial");
  expect(reader.getState()).toMatchObject({ status: "denied", data: undefined });
  events.start();
  purgeGuardedQueries(client);
  events.failure(new ApiError(403, "previous account"), { retrying: true });
  events.success("previous account retry");
  expect(reader.getState().status).toBe("checking");
  expect(claimGuardedCache(client, entry)).toBe(false);
  expect(claimGuardedCache(client, entry)).toBe(true);
  dispose();
});

it("accepts unclaimed cache entries only before the client's first purge, even without readers", () => {
  const client = {};
  const entry = {};
  const other = {};
  expect(claimGuardedCache(client, {})).toBe(true);
  purgeGuardedQueries(client);
  expect(claimGuardedCache(client, entry)).toBe(false);
  expect(claimGuardedCache(client, entry)).toBe(true);
  expect(claimGuardedCache(client, other)).toBe(false);
  purgeGuardedQueries(client);
  expect(claimGuardedCache(client, entry)).toBe(false);
  expect(claimGuardedCache({}, {})).toBe(true);
});

it("readers of one request can both accept its new retry after a shared denial", () => {
  const client = {};
  const first = observe(client);
  const second = observe(client);
  const denial = new ApiError(403, "shared");
  first.events.start();
  second.events.start();
  first.events.failure(denial, { retrying: true });
  expect(second.reader.getState().status).toBe("denied");
  second.events.failure(denial, { retrying: true });
  first.events.success("retry");
  second.events.success("retry");
  expect(first.reader.getState().data).toBe("retry");
  expect(second.reader.getState().data).toBe("retry");
  first.dispose();
  second.dispose();
});
