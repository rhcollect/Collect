/// <reference types="vite/client" />

declare module "/logo.png" {
  const src: string;
  export default src;
}

interface ImportMetaEnv {
  /** Base URL of the worker API, e.g. https://api.pwa.com. Unset = self-contained preview. */
  readonly VITE_API_URL?: string;
  readonly VITE_RH_RPC_URL?: string;
  readonly VITE_USDG_ADDRESS?: string;
  readonly VITE_PACK_SALE_ADDRESS?: string;
  readonly VITE_MIRROR_ADDRESS?: string;
  readonly VITE_MARKETPLACE_ADDRESS?: string;
  readonly VITE_TOKEN_ADDRESS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
