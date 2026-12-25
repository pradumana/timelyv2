/// <reference types="vite/client" />

// CSS modules
declare module '*.module.css' {
  const classes: Record<string, string>;
  export default classes;
}
