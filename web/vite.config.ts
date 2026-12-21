import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    // In development the page is served by Vite (port 5173) and the API runs
    // on port 3000. Forwarding /v1 keeps the browser on one origin, exactly
    // like production, so there is no CORS and cookies behave the same.
    proxy: {
      "/v1": "http://localhost:3000",
    },
  },
});
