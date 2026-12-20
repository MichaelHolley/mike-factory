import { createApp } from "vue";
import App from "./App.vue";
import { router } from "./router.ts";
import "./style.css";

createApp(App).use(router).mount("#app");

// Keep development free of a persistent worker and don't let installation failures break the app.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((error: unknown) => {
      console.warn("Could not register the app's service worker", error);
    });
  });
}
