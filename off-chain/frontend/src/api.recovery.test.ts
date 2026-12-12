import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, recoverMissionCommands, setSessionToken } from './api';
import { operation, policy } from './test/apiMock';

const reply = (data: unknown) => ({
  ok: true, status: 200, text: async () => JSON.stringify({ok:true, data}),
});
afterEach(() => { setSessionToken(''); vi.unstubAllGlobals(); });

describe('P1 · dashboard command recovery', () => {
  it('uses only an explicitly provided credential and forgets it on logout', async () => {
    const transport = vi.fn().mockResolvedValue(reply([]));
    vi.stubGlobal('fetch', transport);
    await api.listOrgs();
    setSessionToken('test-only');
    await api.listOrgs();
    setSessionToken('');
    await api.listOrgs();
    expect(transport.mock.calls.map(c => c[1].headers.Authorization)).toEqual([undefined, 'Bearer test-only', undefined]);
    expect(sessionStorage.length).toBe(0);
  });

  it.each(['root','delegate'])('recovers %s by the original ID after a lost response', async kind => {
    const transport = vi.fn().mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(reply(operation({operationId:'original',paymentState:'CONFIRMED'})));
    vi.stubGlobal('fetch', transport);
    const submit = (operationId: string) => kind === 'root'
      ? api.createRootMission('A', { operationId, amount:'10000000', policy:policy() })
      : api.delegateMission('mission', { operationId, children:[] }, 'A');
    await expect(submit('original')).rejects.toThrow('original');
    await expect(submit('second')).rejects.toThrow('CONFIRMED');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1]![0]).toBe('/api/operations/original');
    expect(transport.mock.calls[1]![1].method ?? 'GET').toBe('GET');
    expect(sessionStorage.length).toBe(0);
  });

  it('checks only the matching organization on reload and never replays a POST', async () => {
    const transport = vi.fn().mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(reply(operation({operationId:'recover',paymentState:'CONFIRMED'})));
    vi.stubGlobal('fetch', transport);
    await expect(api.delegateMission('mission', { operationId:'recover',children:[] }, 'A')).rejects.toThrow('recover');
    expect(await recoverMissionCommands('devnet', 'B')).toEqual([]);
    expect((await recoverMissionCommands('devnet', 'A'))[0]).toContain('CONFIRMED');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1]![0]).toBe('/api/operations/recover');
    expect(sessionStorage.length).toBe(0);
  });

  it('pins both the identifier and expiry when the original POST never reached the server', async () => {
    const transport = vi.fn().mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ok:false, status:400, text:async () => JSON.stringify({ok:false,
        error:{code:'VALIDATION_ERROR',message:"Operation 'original' not found",retryable:false}})})
      .mockResolvedValueOnce(reply({operation:operation({operationId:'original',paymentState:'CONFIRMED'})}));
    vi.stubGlobal('fetch', transport);
    const submit = (operationId:string, expiryMs:number) => api.createRootMission('A', {
      operationId, amount:'10000000', policy:{ ...policy(), expiryMs },
    });
    await expect(submit('original', 999)).rejects.toThrow('original');
    await submit('second', 1500);
    expect(transport.mock.calls[2]![1].body).toEqual(transport.mock.calls[0]![1].body);
  });

  it('retains one top-up ID and rejects a silent change of destination', async () => {
    const transport = vi.fn().mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(reply({topupId:'one', status:'CONFIRMED'}));
    vi.stubGlobal('fetch', transport);
    const amount = {orgId:'org-a', totalLovelace:'10000000'};
    await expect(api.createTestTopUp({topupId:'one',...amount})).rejects.toThrow('one');
    await expect(api.createTestTopUp({...amount, topupId:'two', totalLovelace:'20000000'})).rejects.toThrow('one');
    await api.createTestTopUp({topupId:'three',...amount});
    expect(transport.mock.calls.map(c => JSON.parse(c[1].body).topupId)).toEqual(['one','one']);
  });
});
