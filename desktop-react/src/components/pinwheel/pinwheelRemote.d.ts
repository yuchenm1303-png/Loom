import type { PinwheelControls } from "./pinwheelEngine";

export function createRemotePinwheel(options: {
  host: HTMLElement;
  canvas: HTMLCanvasElement;
  hit: HTMLButtonElement;
  art: { n56: string; n59: string };
  calm?: boolean;
  restsAfter: number;
}): Promise<PinwheelControls | null>;
