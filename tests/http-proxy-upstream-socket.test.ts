import { describe, expect, it } from 'vitest';
import * as net from 'node:net';
import { keepLateSocketErrorsHandled } from '../src/http-proxy/upstream-socket.js';

describe('keepLateSocketErrorsHandled', () => {
  it('adds one listener however often a pooled socket is handed to a new request', () => {
    const socket = new net.Socket();
    for (let request = 0; request < 20; request += 1) keepLateSocketErrorsHandled(socket);
    expect(socket.listenerCount('error')).toBe(1);
    socket.destroy();
  });

  it('keeps an error on a socket nothing else listens to from being thrown', () => {
    const socket = new net.Socket();
    keepLateSocketErrorsHandled(socket);
    expect(() => socket.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
    socket.destroy();
  });
});
