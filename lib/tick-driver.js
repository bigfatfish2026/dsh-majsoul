/**
 * 业务定时器 → dsh-timer `schedule` 服务的驱动源（薄驱动，带回落）。
 *
 * dsh-majsoul / dsh-speak-up-qq 这类插件原来自带 `setInterval`。第五刀批 3 把
 * 定时的「拍子」交给 dsh-timer：本模块向 `schedule` 注册一条 every 规则，向
 * `events` 订一个 volatile tick topic，收到 tick 就让调用方跑业务逻辑。
 *
 * 但拍子不能只剩一条命——dsh-timer 没挂、events 没挂、注册被拒（EV-006）、
 * 服务中途消失、tick 断流，任何一条都得退回插件自己的定时器，否则插件会
 * 静默地再也不干活。四条回落路径：
 *
 * - `events` / `schedule` 服务不在了：退回自己的定时器，每次巡检再探一次，
 *   服务中途出现就切过去。
 * - 注册被拒（EV-006 等）：退回自己的定时器，冷却半小时再试，别每拍刷 warn。
 * - 服务中途消失（`ctx.get` 探不到，或 `internal/service` 收到销毁）：当场回落。
 * - tick 断流（dsh-timer 停了、规则被撤）：连续 `stallFactor` 个周期没 tick 就
 *   退订 + 注销规则 + 恢复自己的定时器，并 warn。
 *
 * 两把锁：
 * - 换源幂等：订阅只有一份、规则只注册一次、切源先停旧再起新（`port.drive`），
 *   重复 reconcile 不会变成两路同时驱动。
 * - 同一拍重复 tick 幂等：payload.periodKey 相同的那一拍只 pulse 一次，补发/重放
 *   不会让业务逻辑（比如掷骰子）多跑一次。
 *
 * 本模块不碰 ctx：events / schedule 由调用方给惰性探针，原生定时器由
 * `port.drive` 起停，这样单测不用造宿主。
 */

/** tick 断流判定：这么多拍没来就认死。 */
const STALL_FACTOR = 3;
/** 注册/订阅失败后的冷却：半小时，别每拍都撞同一堵墙。 */
const RETRY_MS = 30 * 60 * 1000;

/** 真时钟：定时器句柄 unref 掉，别拽着进程不放。 */
export const realClock = {
  now: () => new Date(),
  setInterval(fn, ms) {
    const handle = setInterval(fn, ms);
    if (typeof handle?.unref === 'function') handle.unref();
    return handle;
  },
  clearInterval(handle) {
    clearInterval(handle);
  },
};

/**
 * 「没有 schedule」分三种原因说，别都写成「dsh-timer 未挂」把排障带错方向：
 * 尚未就绪 / 已就绪但本插件没拿到句柄 / 规则被撤。文案跟其它插件逐字一致。
 */
const SCHEDULE_ABSENT = Object.freeze({
  notReady: 'schedule 服务尚未就绪（dsh-timer 未挂或还没 apply）',
  noHandle: 'schedule 服务已就绪过，但本插件没拿到句柄（inject/ctx.get 未生效，或服务正在重载）',
  ruleRevoked: 'schedule 规则被撤（曾注册成功，现不在规则表里）',
});

function scheduleAbsentReason(seenInstance) {
  return seenInstance ? SCHEDULE_ABSENT.noHandle : SCHEDULE_ABSENT.notReady;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function codeOf(error) {
  const code = error?.code;
  return typeof code === 'string' && code ? code : 'ERR';
}

/**
 * @param {{
 *   topic: string,
 *   ruleId: string,
 *   subscriberId: string,
 *   everyMs: number,
 *   port: {
 *     pulse: (source: 'interval'|'tick', payload?: unknown) => unknown,
 *     drive: (source: 'interval'|'tick') => void,
 *   },
 *   events?: () => object|undefined,
 *   schedule?: () => object|undefined,
 *   eventDef?: { name: string, version: number, durability: string },
 *   tag?: string,
 *   stallFactor?: number,
 *   retryMs?: number,
 *   clock?: typeof realClock,
 *   info?: (message: string) => void,
 *   warn?: (message: string) => void,
 * }} options
 */
export function createTickDriver(options) {
  const { topic, ruleId, subscriberId, everyMs, port } = options;
  const events = options.events ?? (() => undefined);
  const schedule = options.schedule ?? (() => undefined);
  const info = options.info ?? (() => {});
  const warn = options.warn ?? (() => {});
  const clock = options.clock ?? realClock;
  const tag = options.tag ?? topic;
  const stallFactor = Number(options.stallFactor) > 0 ? Number(options.stallFactor) : STALL_FACTOR;
  const retryMs = Number(options.retryMs) >= 0 ? Number(options.retryMs) : RETRY_MS;
  /**
   * 事件类型注册项。volatile：tick 是「到点了」的信号，不是业务数据，不该在
   * 事件表里留行，也不需要重放。payload 只带 name / firedAt / periodKey。
   */
  const eventDef = options.eventDef ?? { name: topic, version: 1, durability: 'volatile' };
  const stallMs = everyMs * stallFactor;

  let mode = 'interval';
  let subscription;
  let ruleRegistered = false;
  let lastTickAt = 0;
  let lastPeriodKey;
  let retryAt = 0;
  /** 上次注册成功的 schedule 实例：换实例等于规则全丢，得在新实例上重挂。 */
  let scheduleInstance;
  /** 「schedule 不在」只播报一次，服务出现过再消失时重新播报。 */
  let absentAnnounced = false;
  /** 「events 不在」同理：不刷屏，服务出现过再消失时重新播报。 */
  let eventsAnnounced = false;
  let watchdog;
  let serviceWatchAttached = false;
  let stopped = false;

  function now() {
    return clock.now().getTime();
  }

  function dropSubscription() {
    const sub = subscription;
    if (!sub) return false;
    subscription = undefined;
    try {
      sub.stop?.();
    } catch (error) {
      warn(`[${tag}] 退订 ${topic} 失败：${messageOf(error)}`);
    }
    return true;
  }

  function dropRule() {
    if (!ruleRegistered) return;
    ruleRegistered = false;
    const service = schedule();
    if (!service) return;
    try {
      service.unregister(ruleId);
    } catch (error) {
      warn(`[${tag}] 注销规则 ${ruleId} 失败：${messageOf(error)}`);
    }
  }

  function stopWatchdog() {
    if (watchdog === undefined) return;
    clock.clearInterval(watchdog);
    watchdog = undefined;
  }

  function startWatchdog() {
    stopWatchdog();
    if (mode !== 'tick') return;
    // 每周期睁一次眼：连续 stallFactor 个周期没 tick 就是断流，不是少跑一拍。
    watchdog = clock.setInterval(() => {
      if (stopped || mode !== 'tick') return;
      const idle = now() - lastTickAt;
      if (idle < stallMs) return;
      fallback(`[${tag}] ${topic} 断流：${Math.round(idle / 60_000)} 分钟没收到 tick`);
    }, everyMs);
  }

  function switchToTick() {
    mode = 'tick';
    lastTickAt = now();
    lastPeriodKey = undefined;
    port.drive('tick');
    startWatchdog();
    info(`[${tag}] ${topic} 已接上（规则 ${ruleId}，every ${everyMs}ms，catchUp=skip），自己的定时器已停`);
  }

  /** 降级：退回自己的定时器，并说明原因。只在 tick 模式下有意义。 */
  function fallback(reason) {
    if (mode !== 'tick' || stopped) return;
    stopWatchdog();
    dropSubscription();
    dropRule();
    mode = 'interval';
    retryAt = now() + retryMs;
    port.drive('interval');
    warn(`${reason}，${tag} 恢复自己的定时器`);
  }

  function ensureSubscription(service) {
    if (subscription) return true;
    // 先注册事件类型，再订阅：顺序反了，dsh-events 会因为 topic 不在注册表拒收。
    try {
      service.defineEvent(eventDef);
    } catch (error) {
      // 重复注册（热重载、上一份 fiber 已注册过）不算失败：注册表里查得到就行。
      if (service.registry?.get?.(topic) === undefined) {
        warn(
          `[${tag}] 注册事件类型 ${topic} 失败（${codeOf(error)}）：${messageOf(error)}，${tag} 仍由自己的定时器驱动`,
        );
        return false;
      }
    }
    try {
      const sub = service.subscribe(
        topic,
        (event) => {
          handleTick(event?.payload);
          return undefined;
        },
        { subscriberId, replay: { mode: 'none' } },
      );
      if (!sub || typeof sub.stop !== 'function') {
        warn(`[${tag}] 订阅 ${topic} 没拿到 stop()，${tag} 仍由自己的定时器驱动`);
        return false;
      }
      subscription = sub;
      info(`[${tag}] 已订阅 ${topic}（volatile，不落事件表）`);
      return true;
    } catch (error) {
      warn(`[${tag}] 订阅 ${topic} 失败：${messageOf(error)}，${tag} 仍由自己的定时器驱动`);
      return false;
    }
  }

  function registerRule(service, announce) {
    try {
      service.register({ id: ruleId, topic, every: everyMs, catchUp: 'skip' });
      ruleRegistered = true;
      scheduleInstance = service;
      if (typeof announce === 'function') announce();
      return true;
    } catch (error) {
      ruleRegistered = false;
      retryAt = now() + retryMs;
      warn(
        `[${tag}] 注册规则 ${ruleId} 失败（${codeOf(error)}）：${messageOf(error)}，${tag} 仍由自己的定时器驱动`,
      );
      return false;
    }
  }

  function handleTick(payload) {
    if (stopped) return;
    // 先记时间：闸掉的那一拍也算「流还活着」，否则 watchdog 会误判断流。
    lastTickAt = now();
    const key = payload?.periodKey;
    if (typeof key === 'string' && key && key === lastPeriodKey) {
      // 同一拍重复到达（补发、重放、订阅重挂）：不再 pulse，业务逻辑不重复跑。
      reconcile();
      return;
    }
    if (typeof key === 'string' && key) lastPeriodKey = key;
    try {
      const result = port.pulse('tick', payload);
      if (result && typeof result.catch === 'function') {
        result.catch((error) => warn(`[${tag}] 处理 ${topic} 抛错：${messageOf(error)}`));
      }
    } catch (error) {
      warn(`[${tag}] 处理 ${topic} 抛错：${messageOf(error)}`);
    }
    reconcile();
  }

  function reconcile() {
    if (stopped) return;

    const eventsService = events();
    if (!eventsService) {
      const had = dropSubscription();
      if (mode === 'tick') {
        fallback(`[${tag}] events 服务不在了`);
      } else if (!eventsAnnounced) {
        eventsAnnounced = true;
        info(`[${tag}] 没有 events 服务，${tag} 由自己的定时器驱动（tick 订阅等它出现再挂）`);
      } else if (had) {
        warn(`[${tag}] events 服务不在了，${tag} 仍由自己的定时器驱动`);
      }
      return;
    }
    eventsAnnounced = false;

    if (!ensureSubscription(eventsService)) return;

    const scheduleService = schedule();
    if (!scheduleService) {
      if (mode === 'tick') {
        fallback(`[${tag}] schedule 服务不在了`);
      } else if (!absentAnnounced) {
        absentAnnounced = true;
        warn(`[${tag}] ${scheduleAbsentReason(scheduleInstance !== undefined)}，${tag} 由自己的定时器驱动，等服务出现再切换`);
      }
      return;
    }

    if (scheduleInstance !== undefined && scheduleInstance !== scheduleService) {
      // 新实例（装上、重启、热重载）：旧规则跟着旧实例没了，得重挂。
      info(`[${tag}] schedule 服务换了实例，规则在新实例上重挂`);
      scheduleInstance = undefined;
      ruleRegistered = false;
      retryAt = 0;
      absentAnnounced = false;
    }

    if (mode === 'tick' && ruleRegistered) return;
    if (now() < retryAt) return;

    if (mode === 'tick') {
      // 已经在 tick 模式但规则丢了（比如被谁 unregister 掉）：重挂，不换源。
      info(`[${tag}] ${SCHEDULE_ABSENT.ruleRevoked}，重挂规则 ${ruleId}`);
      registerRule(scheduleService, () => info(`[${tag}] 规则 ${ruleId} 已重挂`));
      return;
    }

    registerRule(scheduleService, () => switchToTick());
  }

  /** 监听已挂（attachServiceWatch 调）：只用于状态展示。 */
  function markServiceWatch() {
    serviceWatchAttached = true;
  }

  /**
   * `internal/service` 事件入口：schedule 就绪/销毁。
   *
   * 就绪返回 true，调用方接着 reconcile——路径和「每拍轮询探到服务」完全一样。
   * 销毁就地回落（清实例缓存 + 退回自己的定时器），别等 3 个周期断流才醒。
   *
   * @param {string} name
   * @param {unknown} value
   * @returns {boolean} 是否该接着 reconcile
   */
  function noteServiceEvent(name, value) {
    if (name !== 'schedule' || stopped) return false;
    if (value) {
      if (scheduleInstance !== value) {
        // 新实例：旧实例上的规则不算数了，清标记让它重挂。
        scheduleInstance = undefined;
        ruleRegistered = false;
      }
      retryAt = 0;
      absentAnnounced = false;
      return true;
    }
    // 先回落再清标记：fallback 里的 dropRule 还要靠 ruleRegistered 判断注销。
    if (mode === 'tick') fallback(`[${tag}] schedule 服务销毁`);
    scheduleInstance = undefined;
    ruleRegistered = false;
    absentAnnounced = false;
    return false;
  }

  return {
    reconcile,
    noteServiceEvent,
    markServiceWatch,
    /**
     * 原生定时器的每一拍：先探源，服务出现/冷却到期/规则被撤都在这一拍补上；
     * 没切到 tick 才跑业务。切到 tick 后 `port.drive('tick')` 会停掉原生定时器。
     */
    onPoll() {
      if (stopped) return;
      reconcile();
      if (mode === 'tick' || stopped) return;
      try {
        const result = port.pulse('interval');
        if (result && typeof result.catch === 'function') {
          result.catch((error) => warn(`[${tag}] 业务拍抛错：${messageOf(error)}`));
        }
      } catch (error) {
        warn(`[${tag}] 业务拍抛错：${messageOf(error)}`);
      }
    },
    tick(payload) {
      handleTick(payload);
    },
    dispose() {
      if (stopped) return;
      stopped = true;
      stopWatchdog();
      dropSubscription();
      dropRule();
      mode = 'interval';
    },
    mode: () => mode,
    status: () => ({
      mode,
      subscribed: subscription !== undefined,
      registered: ruleRegistered,
      lastTickAt,
      lastPeriodKey,
      scheduleInstance,
      serviceWatchAttached,
    }),
  };
}

/**
 * 挂 `internal/service` 监听：schedule 就绪就重挂规则，不用等下一拍轮询。
 *
 * ⚠ 回调整体包 try/catch 是硬要求：dsh-events 的 emit 不兜错，监听器抛出去
 * 会冒到 timer 的 provide/effect，可能把 timer 的 apply 弄挂。catch 里只 warn。
 *
 * @param {{ on: (event: string, listener: (...args: any[]) => unknown) => () => void }} ctx
 * @param {{ noteServiceEvent: (name: string, value: unknown) => boolean, reconcile: () => void, markServiceWatch?: () => void }} driver
 * @param {{ tag?: string, warn?: (message: string) => void }} [options]
 * @returns {() => void} 摘监听
 */
export function attachServiceWatch(ctx, driver, options = {}) {
  const tag = options.tag ?? 'tick';
  const warn = options.warn ?? (() => {});
  if (typeof driver.markServiceWatch === 'function') driver.markServiceWatch();
  const off = ctx.on('internal/service', (name, value) => {
    try {
      if (name !== 'schedule') return;
      if (!driver.noteServiceEvent(name, value)) return;
      driver.reconcile();
    } catch (error) {
      warn(`[${tag}] internal/service 监听处理失败（name=${String(name)}）：${messageOf(error)}`);
    }
  });
  return () => {
    try {
      off?.();
    } catch (error) {
      warn(`[${tag}] 摘 internal/service 监听失败：${messageOf(error)}`);
    }
  };
}
