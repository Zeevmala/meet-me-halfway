declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("../../src/worker");
  }
  interface Env {
    SESSION: DurableObjectNamespace<
      import("../../src/session-object").SessionObject
    >;
  }
}
