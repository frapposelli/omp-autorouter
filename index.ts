// omp discovers `<extensions>/autorouter/index.ts`. The extension itself lives in src/:
//   src/domain  routing logic: no I/O, no omp        src/view  terminal rows and the editor
//   src/infra   files and the judge gateway process   src/host  wiring into omp
export { default } from "./src/host/extension.ts";
