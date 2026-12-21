import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export const name = 'openfars-dsh-sdk-resume';
export const inject = ['agents'];

export async function apply(ctx, config) {
  const require = createRequire(config.runtimeExecutable);
  const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')));
  const { HarnessSdkJsonRpcServer } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-sdk-jsonrpc-server')));
  const { JsonRpcLineTransport } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-sdk-protocol')));

  class ResumeServer extends HarnessSdkJsonRpcServer {
    async handleRequest(method, params) {
      if ((method === 'session/resume' || method === 'session/prompt') && params.sessionId !== config.sessionId) {
        throw new Error('SDK request does not match the validated native session');
      }
      const result = await super.handleRequest(method, params);
      if (method !== 'session/resume') return result;
      // DSH restores its own session and returns {}. The runtime also needs the
      // retained sequence to reject gaps and replays in the next live turn.
      const session = this.sessions.get(params.sessionId)?.handle.agent.session;
      if (!session || session.id !== config.sessionId) {
        throw new Error('DSH did not restore the validated native session');
      }
      return { sessionId: session.id, lastSequence: session.ownEvents().at(-1)?.seq ?? -1 };
    }
  }

  const transport = new JsonRpcLineTransport(process.stdin, process.stdout);
  const server = new ResumeServer(ctx, transport, { maxTokensAsSuccess: false, startupWaitMs: 5000 });
  ctx.provide('sdkSessionActivation', { ready: true });
  const rootFiber = ctx[Context.root].fiber;
  let exitTask;
  const disposeAndExit = () => exitTask ??= (async () => {
    await Promise.allSettled([Promise.resolve().then(() => transport.flush())]);
    await Promise.allSettled([Promise.resolve().then(() => rootFiber.dispose())]);
    process.exit(0);
  })();
  transport.onRequest(async (method, params) => {
    if (method === 'initialize') await ctx.get('loader')?.await();
    const result = await server.handleRequest(method, params);
    if (method === 'shutdown') setImmediate(disposeAndExit);
    return result;
  });
  ctx.effect(() => {
    transport.start();
    return async () => {
      await server.shutdown();
      transport.close();
    };
  }, 'openfars.jsonrpc.resume');
}
