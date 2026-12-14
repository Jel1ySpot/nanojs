import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://jel1yspot.github.io",
  base: "/nanojs/",
  markdown: { shikiConfig: { theme: "github-dark" } },
});
