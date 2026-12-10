/** @jsxImportSource @oh-my-pi/pi-tui */
// Mounts the `/router models` panel as a canvas node: omp delivers keys, pastes and mouse reports to
// a node, whereas a plain rows object receives keys only. Loaded lazily by index.ts because the
// pi-tui JSX runtime exists only inside the omp host; without it the editor falls back to keys only.

import { signal } from "@oh-my-pi/pi-tui";
import type { GuardedView } from "../view/configui.ts";

export function configNode(make: (requestRender: () => void) => GuardedView) {
  const rev = signal(0);
  const view = make(() => rev.set(rev() + 1));
  return (
    <canvas
      paint={(width: number) => {
        rev();
        return view.render(width);
      }}
      onKey={(k: { kind: string; raw: string }) => {
        if (k.kind !== "release") view.handleInput(k.raw);
        return true;
      }}
      onPaste={(p: { text: string }) => {
        view.paste(p.text);
        return true;
      }}
      onMouse={(e: { row: number; col: number; button: string; action: string }) => {
        view.handleMouse(e);
        return true;
      }}
    />
  );
}
