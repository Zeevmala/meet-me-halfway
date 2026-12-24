declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./worker");
  }
  interface Env {
    SESSION: DurableObjectNamespace<import("./session-object").SessionObject>;
  }
}
