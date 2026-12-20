import {createDeferred} from './async';

interface SwitchScenario<Slot, T> {
  from: Slot;
  to: Slot;
  returnToStart?: boolean;
  current(): Slot;
  switchTo(slot: Slot): void | Promise<void>;
  /** Install request as the mock and return the operation through its final UI update. */
  start(request: () => Promise<T>): Promise<void>;
  reply: T;
  showsLateReply(): boolean;
}

/** ADR-0227 I-3: even after returning to A, its earlier reply must not reach the screen. */
export function createAccountSwitch(act: (work: () => Promise<void>) => Promise<unknown>) {
  return async function accountSwitch<Slot extends string | number, T>(
    scenario: SwitchScenario<Slot, T>,
  ): Promise<void> {
    const {from, to, returnToStart} = scenario;
    if (from === to || scenario.current() !== from) throw new Error('Expected distinct accounts starting at A');

    const started = createDeferred<void>();
    const held = createDeferred<T>();
    let finished = false;
    const operation = scenario.start(() => {
      started.resolve();
      return held.promise;
    }).then(() => { finished = true; });
    try {
      await Promise.race([started.promise, operation]);
      if (finished) throw new Error('No pending request');
      for (const target of returnToStart ? [to, from] : [to]) {
        await act(async () => { await scenario.switchTo(target); });
        if (scenario.current() !== target) throw new Error('Account did not switch');
        if (finished) throw new Error('Request completed before release');
      }
      if (scenario.showsLateReply()) throw new Error('Reply already visible before release');
    } finally {
      await act(async () => {
        held.resolve(scenario.reply);
        await operation;
      });
    }
    if (scenario.current() !== (returnToStart ? from : to) || scenario.showsLateReply()) {
      throw new Error('Late reply changed the active screen');
    }
  };
}
