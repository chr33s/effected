# @chr33s/effected-reylo-tooling

The SQL compiler host behind [`@chr33s/effected-reylo`](https://www.npmjs.com/package/@chr33s/effected-reylo): the `.sql` Node loader, the Vite, Rolldown, Rollup, and esbuild plugins, the TypeScript content mapper, `.reylo.yaml` resolution, and the analysis sessions that run the Reylo native engine.

`@chr33s/effected-reylo` depends on `effect` alone, so applications that only run precompiled queries install nothing else. Install this package where `.sql` files are compiled — development, CI, and `node --import @chr33s/effected-reylo/register` deployments:

```sh
npm install -D @chr33s/effected-reylo-tooling@0.11.0
```

Keep importing the entries from `@chr33s/effected-reylo` (`@chr33s/effected-reylo/register`, `@chr33s/effected-reylo/vite`, `@chr33s/effected-reylo/rolldown`, `@chr33s/effected-reylo/rollup`, `@chr33s/effected-reylo/esbuild`, and the `@chr33s/effected-reylo` content mapper); they forward here. The native Reylo engine (`@reylosql/engine-<platform>@0.12.0`) is installed automatically as an optional dependency. See the `@chr33s/effected-reylo` README and SPEC for configuration.
