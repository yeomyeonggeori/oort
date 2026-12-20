import {describe, expect, it} from 'vitest';
import {accountSwitch} from '@/testkit';

function run(returnToStart: boolean, guard: 'epoch' | 'slot' | 'none') {
  let slot = 1;
  let epoch = 0;
  let visible = '';
  const events: string[] = [];
  return accountSwitch({
    from: 1, to: 2, returnToStart,
    current: () => slot,
    async switchTo(next) {
      await Promise.resolve();
      slot = next;
      ++epoch;
      events.push(`switch ${slot}`);
    },
    async start(request) {
      const initial = {slot, epoch};
      await Promise.resolve();
      events.push(`request ${slot}`);
      const reply = await request();
      events.push(`reply ${slot}`);
      if (guard === 'none' || (slot === initial.slot && (guard === 'slot' || epoch === initial.epoch))) {
        visible = reply;
      }
    },
    reply: 'old',
    showsLateReply: () => visible === 'old',
  }).then(() => events);
}

describe('accountSwitch', () => {
  it('holds the request across each completed switch', async () => {
    await expect(run(false, 'epoch')).resolves.toEqual(['request 1', 'switch 2', 'reply 2']);
    await expect(run(true, 'epoch')).resolves.toEqual(['request 1', 'switch 2', 'switch 1', 'reply 1']);
  });

  it('rejects a write into B and a slot-only guard after returning to A', async () => {
    await expect(run(false, 'none')).rejects.toThrow('Late reply');
    await expect(run(true, 'slot')).rejects.toThrow('Late reply');
  });
});
