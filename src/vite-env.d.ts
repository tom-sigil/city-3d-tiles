/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_GOOGLE_API_KEY: string;
  readonly VITE_PROXY_WS_URL: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
