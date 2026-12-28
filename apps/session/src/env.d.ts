declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./worker");
  }
  interface Env {
    SESSION: DurableObjectNamespace<import("./session-object").SessionObject>;
    ASSETS: Fetcher;
    CREATE_LIMIT: import("./worker").Limiter;
    CONNECT_LIMIT: import("./worker").Limiter;
    /** Where the fair point service is. Without it the session shows the stand-in. */
    FAIR_POINT_URL?: string;
    /** The service's secret. Set as a Worker secret, never in a file. */
    FAIR_POINT_TOKEN?: string;
  }
}
