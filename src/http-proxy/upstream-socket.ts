import type { Socket } from 'node:net';

const guardedSockets = new WeakSet<Socket>();

/**
 * Give an upstream socket an 'error' listener of its own, so an error that arrives after the
 * request has let go of the socket cannot become an uncaught exception.
 *
 * Node lets go too early in 22, in 24 before 24.20.0, in 25, and in 26 before 26.7.0. An upstream
 * can answer in full before it has read the whole request body (an early 429, say). If writing the
 * rest of the body then fails, those versions can still finish the request: it releases the socket
 * (emitting 'free'), which removes the request's 'error' listener, and then emits the write error
 * on the socket with nothing listening. Unless the process has an 'uncaughtException' handler, that
 * ends it, and in proxy mode with no clodex model routes nothing installs one.
 *
 * While a request holds the socket, Node's own listener still reports every error to it, whichever
 * listener runs first. The socket is destroyed either way: an error leaves it unusable.
 */
export function keepLateSocketErrorsHandled(socket: Socket): void {
  if (guardedSockets.has(socket)) return;
  guardedSockets.add(socket);
  socket.on('error', () => socket.destroy());
}
