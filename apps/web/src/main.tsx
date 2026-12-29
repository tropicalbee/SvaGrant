import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./index.css";
import { App } from "./App";
import { watchInvitation } from "./route";

// Before anything renders: an invitation token leaves the address at once.
watchInvitation(window);

const stored = (() => {
  try {
    return localStorage.getItem("svagrant-theme");
  } catch {
    return null;
  }
})();
document.documentElement.classList.toggle("dark", stored === "dark");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
