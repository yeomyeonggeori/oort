import {accountSwitch} from './index';

function fixture() {
  let workspace = 'a';
  let version = 0;
  let visible = '';
  return {
    from: 'a', to: 'b',
    current: () => workspace,
    switchTo(next: string) {
      workspace = next;
      ++version;
    },
    async start(request: () => Promise<string>) {
      const before = version;
      const reply = await request();
      if (before === version) visible = reply;
    },
    reply: 'late',
    showsLateReply: () => visible === 'late',
  };
}

describe('accountSwitch', () => {
  it.each([false, true])('checks the active workspace, returnToStart=%s', async returnToStart => {
    const scenario = fixture();
    await accountSwitch({...scenario, returnToStart});
    expect(scenario.current()).toBe(returnToStart ? 'a' : 'b');

    let visible = '';
    await expect(accountSwitch({
      ...fixture(), returnToStart,
      async start(request) { visible = await request(); },
      showsLateReply: () => visible === 'late',
    })).rejects.toThrow('Late reply');
  });

  it('rejects a missing request or a no-op switch', async () => {
    await expect(accountSwitch({...fixture(), start: async () => {}})).rejects.toThrow('No pending');
    await expect(accountSwitch({...fixture(), start: async request => { void request(); }}))
      .rejects.toThrow('No pending');
    await expect(accountSwitch({...fixture(), switchTo: () => {}})).rejects.toThrow('did not switch');
  });
});
