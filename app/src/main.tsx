// The Buffer polyfill must run before any Solana library loads: ESM imports are hoisted, so App is imported dynamically.
import "./polyfills";
import "./styles.css";

const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");
const { createElement } = await import("react");
createRoot(document.getElementById("root")!).render(createElement(App));
