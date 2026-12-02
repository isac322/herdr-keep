// Optional runtime globals probed dynamically via `typeof ... === "function"` in QuickJS / Node / Bun.
declare var TextDecoder:
  | { new (label?: string): { decode(input?: Uint8Array): string } }
  | undefined;

declare var TextEncoder:
  | { new (): { encode(input?: string): Uint8Array } }
  | undefined;

declare var btoa: ((data: string) => string) | undefined;

declare var setTimeout:
  | ((handler: (...args: any[]) => void, timeout?: number) => unknown)
  | undefined;

declare var clearTimeout: ((id: unknown) => void) | undefined;

declare var queueMicrotask: ((callback: () => void) => void) | undefined;
