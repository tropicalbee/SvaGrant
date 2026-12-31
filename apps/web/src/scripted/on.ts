/** True in the build that needs no services (vite build --mode static). */
export const scripted = import.meta.env.MODE === "static";
