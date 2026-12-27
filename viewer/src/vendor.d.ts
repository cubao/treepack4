// The viewer is buildable without the optional local WASM peer.
declare module "@cubao/notshapely";
declare module "modern-monaco/editor-worker" {
  export function initializeWorker(client: new () => object): void;
}
