import { afterEach, expect, test } from "bun:test";
import {
  getCachedStartupHealth,
  invalidateStartupHealthCache,
  resetStartupHealthCacheForTests,
} from "../../src/server/startup-health-cache";
import { startupHealthFixture } from "../helpers/startup-health";

afterEach(() => resetStartupHealthCacheForTests());

test("a startup-health read does not wait again for a diagnostic that just went unanswered", async () => {
  const config = { codexAutoStart: true };
  let now = 0;
  let waits = 0;
  let next = startupHealthFixture();
  const deps = {
    now: () => now,
    probe: async () => next,
    waitForProbe: <T>(probe: Promise<T>) => { waits += 1; return probe; },
  };
  const expire = () => { now += 31_000; };

  expect((await getCachedStartupHealth(config, deps)).diagnosticStale).toBe(false);
  expire();
  next = startupHealthFixture({ diagnosticStale: true });
  await getCachedStartupHealth(config, deps);
  expect(waits).toBe(2);

  // The diagnostic just went unanswered: the next read is served at once, marked stale.
  expire();
  next = startupHealthFixture();
  const unwaited = await getCachedStartupHealth(config, deps);
  expect({ waits, stale: unwaited.diagnosticStale }).toEqual({ waits: 2, stale: true });

  // It still ran in the background. Once it answers, readers wait for a fresh one again.
  await new Promise(resolve => setImmediate(resolve));
  expect((await getCachedStartupHealth(config, deps)).diagnosticStale).toBe(false);
  expire();
  await getCachedStartupHealth(config, deps);
  expect(waits).toBe(3);

  // A diagnostic that ends unanswered with no reader waiting restarts the five minutes.
  expire();
  next = startupHealthFixture({ diagnosticStale: true });
  await getCachedStartupHealth(config, deps);
  const unansweredSince = now;
  expire();
  await getCachedStartupHealth(config, deps);
  await new Promise(resolve => setImmediate(resolve));
  now = unansweredSince + 5 * 60_000;
  await getCachedStartupHealth(config, deps);
  expect(waits).toBe(4);
});

test("a startup-health read that outlasted its wait is not repeated by the next reader", async () => {
  const config = { codexAutoStart: true };
  let now = 0;
  let waits = 0;
  let finish: (value: ReturnType<typeof startupHealthFixture>) => void = () => {};
  const deps = {
    now: () => now,
    probe: () => new Promise<ReturnType<typeof startupHealthFixture>>(resolve => { finish = resolve; }),
    waitForProbe: async () => { waits += 1; return null; },
  };

  expect((await getCachedStartupHealth(config, deps)).diagnosticStale).toBe(true);
  expect((await getCachedStartupHealth(config, deps)).diagnosticStale).toBe(true);
  expect(waits).toBe(1);

  // A settings save drops the cached reading, not the memory. That lasts five minutes.
  invalidateStartupHealthCache();
  now = 5 * 60_000 - 1;
  await getCachedStartupHealth(config, deps);
  expect(waits).toBe(1);
  now = 5 * 60_000;
  await getCachedStartupHealth(config, deps);
  expect(waits).toBe(2);

  finish(startupHealthFixture());
  await new Promise(resolve => setImmediate(resolve));
  expect((await getCachedStartupHealth(config, deps)).diagnosticStale).toBe(false);
});

test("a startup-health diagnostic overtaken by a settings save still stops the next reader waiting", async () => {
  const config = { codexAutoStart: true };
  let waits = 0;
  let finish: (value: ReturnType<typeof startupHealthFixture>) => void = () => {};
  const deps = {
    now: () => 0,
    probe: () => new Promise<ReturnType<typeof startupHealthFixture>>(resolve => { finish = resolve; }),
    waitForProbe: <T>(probe: Promise<T>) => { waits += 1; return probe; },
  };

  const first = getCachedStartupHealth(config, deps);
  await new Promise(resolve => setImmediate(resolve));
  invalidateStartupHealthCache();
  finish(startupHealthFixture({ diagnosticStale: true }));
  expect((await first).diagnosticStale).toBe(true);

  expect((await getCachedStartupHealth(config, deps)).diagnosticStale).toBe(true);
  expect(waits).toBe(1);
});

test("a startup-health reader that ends unanswered keeps the wait a newer fresh diagnostic restored", async () => {
  const config = { codexAutoStart: true };
  let now = 0;
  let waits = 0;
  const finish: Array<(value: ReturnType<typeof startupHealthFixture>) => void> = [];
  const deps = {
    now: () => now,
    probe: () => new Promise<ReturnType<typeof startupHealthFixture>>(resolve => { finish.push(resolve); }),
    waitForProbe: <T>(probe: Promise<T>) => { waits += 1; return probe; },
  };

  const overtaken = getCachedStartupHealth(config, deps);
  await new Promise(resolve => setImmediate(resolve));
  invalidateStartupHealthCache();
  const newer = getCachedStartupHealth(config, deps);
  await new Promise(resolve => setImmediate(resolve));
  finish[1]!(startupHealthFixture());
  expect((await newer).diagnosticStale).toBe(false);
  finish[0]!(startupHealthFixture({ diagnosticStale: true }));
  await overtaken;

  now += 31_000;
  void getCachedStartupHealth(config, deps);
  await new Promise(resolve => setImmediate(resolve));
  expect(waits).toBe(3);
});
