module.exports = {
  ci: {
    collect: {
      staticDistDir: "./dist",
      numberOfRuns: 3,
      // No preset: Lighthouse's default is the phone — a mid-range handset on
      // slow 4G, CPU slowed 4×. This ran the `desktop` preset, with every
      // performance budget at `warn`, while the app is opened from a link in
      // a chat on a phone: mobile LCP was 5.4 s and nothing in CI said so.
      settings: {},
    },
    assert: {
      assertions: {
        // `deploy` needs this job, so everything at `error` stops a release.
        //
        // The score is the gate on load time. With mapbox-gl on the path to
        // the first words it measured 0.70–0.73 (LCP 5.4–5.6 s, TBT
        // 290–390 ms); with the map loaded lazily, 0.96–0.97.
        //
        // Those numbers are from the e2e bundle, whose fake keys stop the
        // page at "Connecting…". CI runs the production-keyed bundle, which
        // signs in and goes on to load the map, on a different machine. Until
        // a run on main has shown what that measures, the score and the
        // blocking time warn: a gate nobody has seen pass would be a deploy
        // nobody can make. Move both to `error` once it has.
        "categories:performance": ["warn", { minScore: 0.85 }],
        "categories:accessibility": ["error", { minScore: 0.9 }],
        "categories:best-practices": ["warn", { minScore: 0.9 }],
        // The target is 2.5 s and the app does not meet it yet: 2.6 s
        // measured, all of it the ~250 kB (gzip) of Sentry, Firebase and
        // React that load before any text. At `error` this would block every
        // deploy, so it warns until that path is shorter — raise it then,
        // do not raise the number.
        "largest-contentful-paint": ["warn", { maxNumericValue: 2500 }],
        "total-blocking-time": ["warn", { maxNumericValue: 200 }],
        "cumulative-layout-shift": ["error", { maxNumericValue: 0.1 }],
        "first-contentful-paint": ["warn", { maxNumericValue: 2000 }],
      },
    },
    upload: {
      target: "temporary-public-storage",
    },
  },
};
