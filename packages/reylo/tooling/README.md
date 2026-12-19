# @chr33s/effected-reylo-tooling

Compiler host behind [`@chr33s/effected-reylo`](https://www.npmjs.com/package/@chr33s/effected-reylo): Node loader, Vite/Rolldown/Rollup/esbuild plugins, TypeScript content mapper, `.reylo.yaml` resolution, and Reylo native engine sessions.

`@chr33s/effected-reylo` depends only on `effect`. Install this package where `.sql` files are compiled (dev, CI, builds, or `register` deployments):

```sh
npm install -D @chr33s/effected-reylo-tooling@0.11.1
```

Import entries from `@chr33s/effected-reylo` (`/register`, `/vite`, `/rolldown`, `/rollup`, `/esbuild`, and the content mapper); they forward here. Installs `@reylosql/engine-<platform>@0.12.0` automatically as an optional dependency. See the [`@chr33s/effected-reylo` README](../README.md) and [SPEC.md](../SPEC.md).
