/**
 * 业务定时器接 dsh-timer schedule 的单测（majsoul 版）。
 *
 * 五类场景：schedule 在 / 不在、EV-006、internal/service 重挂、tick 断流回落、
 * 同一拍重复 tick 幂等。故障路径一律「退回自己的定时器 + warn」，不能静默停摆，
 * 也不能两路同时驱动。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachServiceWatch, createTickDriver } from '../lib/tick-driver.js';

const TICK_TOPIC = 'majsoul.watch.tick';
const TICK_RULE_ID = 'majsoul.watch';
const T0 = Date.parse('2026-11-09T12:00:00+08:00');
const EVERY = 10 * 60 * 1000;

function fakeClock(start = T0) {
  let now = start;
  const intervals = new Map();
  const intervalMs = [];
  let seq = 0;
  return {
    now: () => new Date(now),
    setInterval(fn, ms) {
      const id = ++seq;
      intervalMs.push(ms);
      intervals.set(id, fn);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    advance(ms) {
      now += ms;
    },
    intervalCount: () => intervals.size,
    lastIntervalMs: () => intervalMs[intervalMs.length - 1],
    fireIntervals() {
      for (const fn of [...intervals.values()]) fn();
    },
  };
}

function fakeEvents() {
  const defs = new Map();
  const subs = new Set();
  const calls = { define: [], subscribe: [], seq: [] };
  return {
    calls,
    defineEvent(def) {
      calls.define.push(def);
      calls.seq.push('define');
      defs.set(def.name, def);
      return def;
    },
    registry: {
      get: (name) => defs.get(name),
      has: (name) => defs.has(name),
    },
    subscribe(pattern, handler, opts) {
      calls.subscribe.push({ pattern, opts });
      calls.seq.push('subscribe');
      const sub = {
        pattern,
        handler,
        stopped: false,
        stop() {
          sub.stopped = true;
          subs.delete(sub);
        },
      };
      subs.add(sub);
      return sub;
    },
    deliver(payload) {
      for (const sub of [...subs]) sub.handler({ payload });
    },
    count: () => subs.size,
  };
}

function fakeSchedule(options = {}) {
  const rules = new Map();
  const calls = { register: [], unregister: [] };
  return {
    calls,
    rules,
    register(def) {
      calls.register.push(def);
      if (options.fail) throw options.fail();
      if (rules.has(def.id)) {
        const error = new Error(`DUP_RULE_ID: ${def.id}`);
        error.code = 'DUP_RULE_ID';
        throw error;
      }
      rules.set(def.id, def);
      return { id: def.id, topic: def.topic };
    },
    unregister(id) {
      calls.unregister.push(id);
      rules.delete(id);
      return true;
    },
    list: () => [...rules.values()],
    listRules: () => [...rules.values()],
  };
}

function fakePort() {
  const pulses = [];
  const drives = [];
  return {
    pulses,
    drives,
    port: {
      pulse(source, payload) {
        pulses.push({ source, payload });
      },
      drive(source) {
        drives.push(source);
      },
    },
  };
}

function ev006(topic) {
  const error = new Error(`EV-006: 事件类型 ${topic} 未注册`);
  error.code = 'EV-006';
  return error;
}

function setup(options = {}) {
  const clock = fakeClock();
  const events = options.events === null ? undefined : options.events ?? fakeEvents();
  const schedule = options.schedule === null ? undefined : options.schedule ?? fakeSchedule();
  const service = { events, schedule };
  const { port, pulses, drives } = fakePort();
  const warns = [];
  const infos = [];
  const driver = createTickDriver({
    topic: TICK_TOPIC,
    ruleId: TICK_RULE_ID,
    subscriberId: 'dsh-majsoul.watch',
    everyMs: EVERY,
    port,
    events: () => service.events,
    schedule: () => service.schedule,
    clock,
    tag: 'majsoul',
    retryMs: 30 * 60 * 1000,
    info: (line) => infos.push(line),
    warn: (line) => warns.push(line),
  });
  return { clock, driver, service, events, schedule, port, pulses, drives, warns, infos };
}

test('schedule 在：先 defineEvent 再 subscribe，注册 every 规则并切 tick', () => {
  const { driver, events, schedule, drives, pulses } = setup();
  driver.reconcile();

  assert.equal(driver.mode(), 'tick');
  assert.deepEqual(events.calls.seq, ['define', 'subscribe'], 'defineEvent 必须先于 subscribe');
  assert.equal(events.calls.define[0].name, TICK_TOPIC);
  assert.equal(events.calls.define[0].version, 1);
  assert.equal(events.calls.define[0].durability, 'volatile');
  assert.equal(events.calls.subscribe[0].pattern, TICK_TOPIC);
  assert.equal(events.calls.subscribe[0].opts.subscriberId, 'dsh-majsoul.watch');
  assert.deepEqual(events.calls.subscribe[0].opts.replay, { mode: 'none' });

  assert.equal(schedule.calls.register.length, 1);
  assert.deepEqual(schedule.calls.register[0], {
    id: TICK_RULE_ID,
    topic: TICK_TOPIC,
    every: EVERY,
    catchUp: 'skip',
  });
  assert.deepEqual(drives, ['tick'], '切 tick 要停掉自己的定时器');

  events.deliver({ name: TICK_TOPIC, firedAt: '2026-11-09T12:00:00.000Z', periodKey: 'majsoul.watch.p1' });
  assert.equal(pulses.length, 1);
  assert.equal(pulses[0].source, 'tick');
  assert.equal(drives.length, 1, '重复 reconcile 不能再换源');
  driver.reconcile();
  assert.equal(schedule.calls.register.length, 1, '规则只注册一次');
  assert.equal(drives.length, 1);
});

test('schedule 不在：留原生定时器、只 warn 一次，服务出现后切过去', () => {
  const { driver, service, drives, warns } = setup({ schedule: null });
  driver.reconcile();
  assert.equal(driver.mode(), 'interval');
  assert.deepEqual(drives, []);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /schedule 服务尚未就绪/);

  driver.reconcile();
  assert.equal(warns.length, 1, '缺失只播报一次，不刷屏');

  service.schedule = fakeSchedule();
  driver.onPoll();
  assert.equal(driver.mode(), 'tick');
  assert.equal(service.schedule.calls.register.length, 1);
  assert.deepEqual(drives, ['tick']);
});

test('events 不在：不订阅也不注册，等服务出现再挂', () => {
  const { driver, service, warns, drives } = setup({ events: null });
  driver.reconcile();
  assert.equal(driver.mode(), 'interval');
  assert.equal(warns.length, 0);
  assert.deepEqual(drives, []);

  service.events = fakeEvents();
  driver.reconcile();
  assert.equal(service.events.calls.seq.length, 2);
  assert.equal(driver.mode(), 'tick');
});

test('注册被拒（EV-006）：退回原生定时器，冷却期内不重复撞墙', () => {
  const { driver, clock, schedule, drives, warns } = setup({
    schedule: fakeSchedule({ fail: () => ev006(TICK_TOPIC) }),
  });
  driver.reconcile();
  assert.equal(driver.mode(), 'interval');
  assert.deepEqual(drives, []);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /EV-006/);

  driver.reconcile();
  assert.equal(schedule.calls.register.length, 1, '冷却期内不再尝试注册');

  clock.advance(30 * 60 * 1000 + 1);
  driver.reconcile();
  assert.equal(schedule.calls.register.length, 2, '冷却到期后允许再试');
  assert.equal(driver.mode(), 'interval');
});

test('internal/service：就绪重挂、销毁回落、再就绪再挂上', () => {
  const { driver, events, service, drives, warns } = setup({ schedule: null });
  const listeners = [];
  const ctx = {
    on(event, fn) {
      const entry = { event, fn };
      listeners.push(entry);
      return () => {
        const index = listeners.indexOf(entry);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
  };
  const emit = (value) => {
    for (const entry of [...listeners]) if (entry.event === 'internal/service') entry.fn('schedule', value);
  };

  const off = attachServiceWatch(ctx, driver, { tag: 'majsoul', warn: (line) => warns.push(line) });

  const first = fakeSchedule();
  service.schedule = first;
  emit(first);
  assert.equal(driver.mode(), 'tick');
  assert.equal(first.calls.register.length, 1);

  emit(undefined);
  assert.equal(driver.mode(), 'interval');
  assert.deepEqual(drives, ['tick', 'interval'], '销毁要当场回落自己的定时器');
  assert.equal(first.calls.unregister.length, 1);
  assert.equal(events.count(), 0, '回落时退订');

  const again = fakeSchedule();
  service.schedule = again;
  emit(again);
  assert.equal(driver.mode(), 'tick', '服务回来要重挂');
  assert.equal(again.calls.register.length, 1);

  off();
  assert.equal(listeners.length, 0);
});

test('internal/service：监听器抛错只 warn，绝不 rethrow', () => {
  const warns = [];
  const listeners = [];
  const ctx = {
    on(event, fn) {
      listeners.push({ event, fn });
      return () => {};
    },
  };
  attachServiceWatch(
    ctx,
    {
      markServiceWatch() {},
      noteServiceEvent: () => true,
      reconcile() {
        throw new Error('boom');
      },
    },
    { tag: 'majsoul', warn: (line) => warns.push(line) },
  );
  assert.doesNotThrow(() => listeners[0].fn('schedule', {}));
  assert.equal(warns.length, 1);
  assert.match(warns[0], /internal\/service/);
});

test('tick 断流：连续 3 个周期没 tick 就回落并只 warn 一次', () => {
  const { driver, clock, events, schedule, drives, warns } = setup();
  driver.reconcile();
  assert.equal(driver.mode(), 'tick');
  assert.equal(clock.lastIntervalMs(), EVERY, 'watchdog 每周期睁一次眼');

  clock.advance(EVERY * 3 - 1);
  clock.fireIntervals();
  assert.equal(driver.mode(), 'tick', '不到 3 个周期不算断流');

  clock.advance(1);
  clock.fireIntervals();
  assert.equal(driver.mode(), 'interval');
  assert.deepEqual(drives, ['tick', 'interval']);
  assert.equal(schedule.calls.unregister.length, 1);
  assert.equal(events.count(), 0);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /断流/);

  clock.fireIntervals();
  assert.equal(warns.length, 1, '回落之后 watchdog 已停，不重复刷');
});

test('同一拍重复 tick 幂等：periodKey 相同只 pulse 一次', () => {
  const { driver, events, pulses } = setup();
  driver.reconcile();
  const tick = { name: TICK_TOPIC, firedAt: '2026-11-09T12:00:00.000Z', periodKey: 'majsoul.watch.p1' };
  events.deliver(tick);
  events.deliver(tick);
  events.deliver({ ...tick });
  assert.equal(pulses.length, 1, '补发/重放同一拍不能重复跑业务');

  events.deliver({ ...tick, periodKey: 'majsoul.watch.p2' });
  assert.equal(pulses.length, 2, '下一拍照常跑');
});

test('dispose：退订、注销规则、停 watchdog', () => {
  const { driver, events, schedule, clock } = setup();
  driver.reconcile();
  driver.dispose();
  assert.equal(events.count(), 0);
  assert.equal(schedule.calls.unregister.length, 1);
  assert.equal(clock.intervalCount(), 0);
  assert.equal(driver.mode(), 'interval');
});
