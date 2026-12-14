import mdx from "@astrojs/mdx";
import { defineConfig } from "astro/config";

export default defineConfig({
  integrations: [mdx()],
  site: "https://jel1yspot.github.io",
  base: "/nanojs/",
  markdown: { shikiConfig: { theme: "github-dark" } },
});
