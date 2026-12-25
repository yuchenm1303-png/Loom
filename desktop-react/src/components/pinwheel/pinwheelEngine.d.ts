export interface PinwheelControls {
  prepare(): Promise<void>;
  start(after?: number): Promise<void>;
  wake(): void;
  hold(ms: number): void;
  stop(): void;
  setCalm(on: boolean): void;
  toggle(): void;
  readonly open: boolean;
  readonly count: { frames: number; ms: number };
}
export function createPinwheel(options: {
  host: HTMLElement;
  canvas: HTMLCanvasElement;
  hit: HTMLButtonElement;
  art: { n56: string; n59: string };
  calm?: boolean;
  awake?: () => boolean;
}): PinwheelControls;
