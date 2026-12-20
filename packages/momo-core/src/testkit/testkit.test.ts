import {describe, expect, expectTypeOf, it, vi} from 'vitest';
import {containsSecretKey} from '../features/chat/secretKey';
import {isOauthRequestUnavailable} from '../features/hostedAgents/oauthConsent';
import {SCHEDULED_COPY} from '../features/scheduled/copy';
import {ApiError} from '../lib/api';
import {
  assertSecretAbsent, blankCopy, copyStringCount, createCopy, createDeferred, createFlush, createMount,
  createOutOfOrderQueue, loginBody, makeFakeSecret, member, missingKeys, runPermissionLossScenario, selfMember,
} from './index';

describe('shared testkit', () => {
  it('keeps member defaults and gives every fixture its own arrays', () => {
    const first = member({id: 'a'});
    const second = member({id: 'a', kind: 'agent'});
    first.channelIds.push('ch');
    first.capabilities.push('test');
    expect(second.channelIds).toEqual([]);
    expect(second.capabilities).toEqual([]);
    expect(first).toMatchObject({workspaceId: 'ws', kind: 'human', status: 'active'});
    expect(second.kind).toBe('agent');
  });

  it('builds independent login fixtures with caller overrides', () => {
    const first = loginBody(selfMember({id: 'me', workspaceId: 'other'}));
    const second = loginBody(selfMember());
    first.member.displayName = 'changed';
    expect(first.member).toMatchObject({id: 'me', workspaceId: 'other'});
    expect(second.member.displayName).toBe('이름');
    expect(second.accessToken).toBe('access-token-1');
  });

  it('tracks all mounts, cleans in reverse order, and permits another cycle', () => {
    const disposed: string[] = [];
    const kit = createMount((name: string) => ({name}), value => disposed.push(value.name));
    expect(kit.mount('a')).toEqual({name: 'a'});
    kit.mount('b');
    kit.cleanup();
    kit.cleanup();
    kit.mount('c');
    kit.cleanup();
    expect(disposed).toEqual(['b', 'a', 'c']);
  });

  it('does not register a render that failed', () => {
    const unmount = vi.fn();
    const kit = createMount(() => { throw new Error('render failed'); }, unmount);
    expect(() => kit.mount()).toThrow('render failed');
    kit.cleanup();
    expect(unmount).not.toHaveBeenCalled();
  });

  it('flush awaits queued promises and timers inside the injected act', async () => {
    const turns: string[] = [];
    const flush = createFlush(async work => {
      turns.push('act');
      await work();
      turns.push('done');
    });
    void Promise.resolve().then(() => turns.push('promise'));
    setTimeout(() => turns.push('timer'), 0);
    await flush(2);
    expect(turns).toEqual(['act', 'promise', 'timer', 'done', 'act', 'done']);
  });
});

describe('copy module lookup and catalog', () => {
  it('reads typed dotted keys from the live module, without a sentence mirror', () => {
    const source = {title: 'Save', nested: {label: 'Cancel'}, fn: () => 'x', list: ['x']};
    const copy = createCopy(source);
    expectTypeOf(copy).parameter(0).toEqualTypeOf<'title' | 'nested.label'>();
    expect(copy('nested.label')).toBe('Cancel');
    source.title = 'Updated';
    expect(copy('title')).toBe('Updated');
  });

  it('rejects missing, inherited, blank, and non-string entries', () => {
    const copy = createCopy({empty: '', spaces: '  ', nested: {title: 'Save'}, fn: () => 'x'});
    for (const key of ['gone', 'toString', 'nested.toString', 'empty', 'spaces', 'nested', 'fn']) {
      expect(() => copy(key as never)).toThrow(/copy/i);
    }
  });

  it('reports missing own keys and undefined values in required order', () => {
    expect(missingKeys({present: 'x', absent: undefined}, ['present', 'absent', 'gone', 'toString']))
      .toEqual(['absent', 'gone', 'toString']);
  });

  it('finds blank nested entries and counts strings without executing functions', () => {
    const fn = vi.fn(() => '');
    const source = {title: 'x', nested: {blank: ' ', rows: ['y', '']}, fn};
    expect(blankCopy(source)).toEqual(['nested.blank', 'nested.rows[1]']);
    expect(copyStringCount(source)).toBe(4);
    expect(fn).not.toHaveBeenCalled();
  });

  it('checks the real shared copy catalog for required keys and blank sentences', () => {
    expect(missingKeys(SCHEDULED_COPY, ['trigger', 'menu', 'dialog', 'errors'])).toEqual([]);
    expect(copyStringCount(SCHEDULED_COPY)).toBeGreaterThan(0);
    expect(blankCopy(SCHEDULED_COPY)).toEqual([]);
    expect(createCopy(SCHEDULED_COPY)('trigger.label')).toBe(SCHEDULED_COPY.trigger.label);
  });
});

describe('controlled responses', () => {
  it('rejects with the original error', async () => {
    const request = createDeferred<string>();
    const failure = new Error('offline');
    request.reject(failure);
    await expect(request.promise).rejects.toBe(failure);
  });

  it('keeps the first request pending while the second finishes', async () => {
    const queue = createOutOfOrderQueue<string>();
    const arrivals: string[] = [];
    const first = queue.request().then(value => arrivals.push(value));
    const second = queue.request().then(value => arrivals.push(value));
    queue.second.resolve('new');
    await second;
    expect(arrivals).toEqual(['new']);
    queue.first.resolve('old');
    await first;
    expect(arrivals).toEqual(['new', 'old']);
    expect(queue.request).toThrow('Unexpected third request');
  });
});

describe('permission loss', () => {
  it.each([403, 404] as const)('keeps access closed after %i and a later failure', async denial => {
    const seen: number[] = [];
    let open = false;
    await runPermissionLossScenario(denial, async status => {
      seen.push(status);
      if (status === 200) open = true;
      else if (isOauthRequestUnavailable(new ApiError(status, 'unavailable'))) open = false;
      return open;
    });
    expect(seen).toEqual([200, denial, 500]);
  });

  it('catches stale access restored when only the latest error is checked', async () => {
    const result = runPermissionLossScenario(403, status => status !== 403);
    await expect(result).rejects.toThrow('closed after 500');
  });

  it('requires real access before denial and immediate loss on denial', async () => {
    await expect(runPermissionLossScenario(403, () => false)).rejects.toThrow('open after 200');
    await expect(runPermissionLossScenario(404, () => true)).rejects.toThrow('closed after 404');
  });
});

describe('secret hygiene', () => {
  it('builds a key recognized by the composer and preserves the supplied prefix', () => {
    const prefix = ['sk', '-ant-', 'api03-'].join('');
    expect(containsSecretKey(prefix)).toBe(false);
    expect(makeFakeSecret(prefix).startsWith(prefix)).toBe(true);
    expect(containsSecretKey(makeFakeSecret(prefix))).toBe(true);
  });

  it('checks keys and serialized values without echoing the secret', () => {
    const secret = makeFakeSecret('whsec_');
    const store = new Map([['theme', 'dark']]);
    expect(() => assertSecretAbsent(store, secret)).not.toThrow();
    expect(() => assertSecretAbsent(store, '')).toThrow('nonempty secret');
    store.set('cache', JSON.stringify({nested: {secret}}));
    expect(() => assertSecretAbsent(store, secret)).toThrow(/^Secret retained in storage$/);
    const snapshot = {[`cache:${secret}`]: 'empty'};
    expect(() => assertSecretAbsent(Object.entries(snapshot), secret)).toThrow(/^Secret retained in storage$/);
  });
});
