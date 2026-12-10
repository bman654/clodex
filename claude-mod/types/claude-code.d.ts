// What this repository's type check needs from the engine's `claude-code` module: the part of the
// engine interface the mod calls, and a loose `Register`. Claude Code writes the full API into the mod folder it loads, and the mod is checked
// against that with `claude plugin validate`; this file is never shipped with the mod.

declare module 'claude-code' {
  type Hook = ($: any, e: any, next: any) => unknown;
  interface Registration {
    catch(hook: Hook): unknown;
  }
  interface On {
    (event: string, hook: Hook): Registration;
    (event: string, matcher: Record<string, unknown>, hook: Hook): Registration;
  }
  export interface EngineInterface {
    env: {
      get(name: string): Promise<string | undefined>;
      set(name: string, value: string | undefined): Promise<unknown>;
    };
    fs: { read(path: string): Promise<string> };
    process: {
      run(argv: readonly string[], init?: { timeoutMs?: number }): Promise<{ exitCode: number; stderr: string }>;
    };
    session: { model(): Promise<string | undefined> };
    /**
     * Nothing answers the merged settings, `{ source }` one source's (`policy` is managed settings),
     * and `{ key }` that key's value in the answer (2.1.267 and later).
     */
    settings: { read(query?: { key?: string; source?: string }): Promise<unknown> };
    ui: { toast(text: string, options?: { place?: 'bar'; key?: string; timeoutMs?: number }): unknown };
  }
  export type Register = (on: On, options?: unknown) => unknown;
}
